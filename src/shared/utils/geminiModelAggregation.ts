/**
 * geminiModelAggregation.ts — pure per-model cross-account aggregation for
 * Google AI Studio (`gemini`) Provider Limits cards.
 *
 * View-only pool rollup: aggregates per-(connectionId, model) self-tracked
 * RPM/TPM/RPD windows into at most ONE card per in-scope model across accounts.
 *
 * Invariants:
 * - Applies strictly to `gemini` (Google AI Studio) self-tracked windows; all
 *   other providers (Antigravity, gemini-cli, Codex, Claude, etc.) are untouched.
 * - Count-based aggregation ONLY: `used = Σ used(active accounts)`,
 *   `total = Σ total(active accounts)` (= per-account limit × N when uniform),
 *   `remaining = max(0, total - used)`, percentage derived from aggregated counts
 *   (NEVER the arithmetic mean of per-account percentages).
 * - Per-window `resetAt`: earliest (min) reset across active accounts that still
 *   have remaining capacity (`remaining > 0`); falls back to latest (max) reset
 *   once the pool is exhausted (`accountsWithCapacity === 0`).
 * - Pool sums never mask dead accounts: each window reports `exhaustedAccountCount` and the
 *   card `exhaustedAccounts`, so the UI flags them while the aggregate is still green.
 * - Pure view helper: never mutates connections, routing quotaCache, cooldowns,
 *   or per-connection pre-dispatch enforcement state.
 */

import {
  GEMINI_AI_STUDIO_PROVIDER_ID,
  GEMINI_AI_STUDIO_QUOTA_SOURCE,
  isGeminiAiStudioUsageConnection,
} from "./geminiAiStudioQuota";

export type GeminiWindowKey = "rpm" | "tpm" | "rpd";

export const GEMINI_WINDOW_ORDER: readonly GeminiWindowKey[] = ["rpm", "tpm", "rpd"];

export const GEMINI_WINDOW_LABELS: Readonly<Record<GeminiWindowKey, "RPM" | "TPM" | "RPD">> = {
  rpm: "RPM",
  tpm: "TPM",
  rpd: "RPD",
};

export interface GeminiAccountWindowSnapshot {
  name: GeminiWindowKey;
  displayName: "RPM" | "TPM" | "RPD";
  used: number;
  total: number;
  remaining: number;
  remainingPercentage: number;
  resetAt: string | null;
  staleAfterReset?: boolean;
}

export interface GeminiAggregatedWindow {
  name: GeminiWindowKey;
  displayName: "RPM" | "TPM" | "RPD";
  model: string;
  used: number;
  total: number;
  remaining: number;
  remainingPercentage: number;
  resetAt: string | null;
  unlimited: false;
  fractionReported: true;
  quotaSource: typeof GEMINI_AI_STUDIO_QUOTA_SOURCE;
  accountsWithCapacity: number;
  activeAccountCount: number;
  /** Active accounts with a positive limit and 0 remaining in this window (Issue #53). */
  exhaustedAccountCount: number;
  exhausted: boolean;
}

export interface GeminiModelAccountBreakdown {
  connectionId: string;
  name: string;
  displayName: string | null;
  email: string | null;
  isActive: boolean;
  exhausted: boolean;
  error: string | null;
  refreshedAt: string | null;
  windows: Record<GeminiWindowKey, GeminiAccountWindowSnapshot>;
  connection: Record<string, unknown>;
}

export interface GeminiAggregatedModelCard {
  model: string;
  provider: typeof GEMINI_AI_STUDIO_PROVIDER_ID;
  plan: string;
  activeAccounts: number;
  totalAccounts: number;
  exhaustedAccounts: number;
  headerSummary: string;
  windows: GeminiAggregatedWindow[];
  windowsByKey: Record<GeminiWindowKey, GeminiAggregatedWindow>;
  accounts: GeminiModelAccountBreakdown[];
  latestRefreshedAt: string | null;
  hasStaleData: boolean;
}

export interface AggregateGeminiModelCardsOptions {
  errors?: Record<string, string | null | undefined>;
  lastRefreshedAt?: Record<string, string | undefined>;
  nowMs?: number;
}

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function toFiniteNonNegative(value: unknown): number {
  const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function clampPercentage(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, value));
}

function parseTimestampMs(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function normalizeResetAtIso(value: unknown): string | null {
  const ms = parseTimestampMs(value);
  return ms !== null && ms > 0 ? new Date(ms).toISOString() : null;
}

function isGeminiWindowKey(key: string): key is GeminiWindowKey {
  return key === "rpm" || key === "tpm" || key === "rpd";
}

function normalizeWindowSnapshot(
  key: GeminiWindowKey,
  raw: unknown
): GeminiAccountWindowSnapshot | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.quotaSource === "string" && raw.quotaSource !== GEMINI_AI_STUDIO_QUOTA_SOURCE) {
    return null;
  }

  const total = toFiniteNonNegative(raw.total);
  const used = toFiniteNonNegative(raw.used);
  const remaining =
    typeof raw.remaining === "number" && Number.isFinite(raw.remaining)
      ? Math.max(0, raw.remaining)
      : Math.max(0, total - used);
  const remainingPercentage = total > 0 ? clampPercentage((remaining / total) * 100) : 0;

  return {
    name: key,
    displayName: GEMINI_WINDOW_LABELS[key],
    used,
    total,
    remaining,
    remainingPercentage,
    resetAt: normalizeResetAtIso(raw.resetAt),
    ...(raw.staleAfterReset === true ? { staleAfterReset: true } : {}),
  };
}

function emptyWindowSnapshot(key: GeminiWindowKey): GeminiAccountWindowSnapshot {
  return {
    name: key,
    displayName: GEMINI_WINDOW_LABELS[key],
    used: 0,
    total: 0,
    remaining: 0,
    remainingPercentage: 0,
    resetAt: null,
  };
}

function extractWindowMapFromRecord(
  record: JsonRecord
): Partial<Record<GeminiWindowKey, GeminiAccountWindowSnapshot>> {
  const out: Partial<Record<GeminiWindowKey, GeminiAccountWindowSnapshot>> = {};
  for (const key of GEMINI_WINDOW_ORDER) {
    if (!(key in record)) continue;
    const snap = normalizeWindowSnapshot(key, record[key]);
    if (snap) out[key] = snap;
  }
  return out;
}

/** True only for Google AI Studio (`gemini`), case-insensitive. */
export function shouldAggregateProviderByModel(provider: string | null | undefined): boolean {
  return isGeminiAiStudioUsageConnection({ provider });
}

/** Format `N active / M account(s)` for aggregated model card headers. */
export function formatModelAccountsHeader(activeAccounts: number, totalAccounts: number): string {
  const active = Math.max(0, Math.floor(activeAccounts));
  const total = Math.max(0, Math.floor(totalAccounts));
  return `${active} active / ${total} account${total === 1 ? "" : "s"}`;
}

/**
 * Human-readable countdown for Gemini rolling 60s (RPM/TPM) and Pacific-day (RPD)
 * reset timestamps. Returns `null` when absent, invalid, or already elapsed.
 */
export function formatGeminiResetCountdown(
  resetAt: string | null | undefined,
  nowMs: number = Date.now()
): string | null {
  const targetMs = parseTimestampMs(resetAt);
  if (targetMs === null) return null;
  const diff = targetMs - nowMs;
  if (diff <= 0) return null;
  if (diff < 60_000) {
    return `${Math.max(1, Math.ceil(diff / 1000))}s`;
  }
  const totalMinutes = Math.floor(diff / 60_000);
  if (totalMinutes < 60) {
    return `${totalMinutes}m`;
  }
  const totalHours = Math.floor(totalMinutes / 60);
  const remMinutes = totalMinutes % 60;
  if (totalHours < 24) {
    return `${totalHours}h ${remMinutes}m`;
  }
  const days = Math.floor(totalHours / 24);
  return `${days}d ${totalHours % 24}h ${remMinutes}m`;
}

/**
 * Aggregate per-window `resetAt` across active serving accounts:
 * - When >= 1 account still has remaining capacity (`remaining > 0`), return the
 *   earliest (min) valid `resetAt` among those accounts with remaining capacity
 *   (or `null` if none carry a pending reset).
 * - When the pool is exhausted (no account has remaining capacity), fall back to
 *   the latest (max) valid `resetAt` across all accounts (or `null` if none).
 */
export function aggregateGeminiWindowResetAt(
  samples: ReadonlyArray<{ remaining: number; resetAt: string | null | undefined }>
): string | null {
  if (!Array.isArray(samples) || samples.length === 0) return null;

  const withCapacity = samples.filter((s) => toFiniteNonNegative(s.remaining) > 0);
  if (withCapacity.length > 0) {
    let earliestMs: number | null = null;
    for (const sample of withCapacity) {
      const ts = parseTimestampMs(sample.resetAt);
      if (ts !== null && ts > 0 && (earliestMs === null || ts < earliestMs)) {
        earliestMs = ts;
      }
    }
    return earliestMs !== null ? new Date(earliestMs).toISOString() : null;
  }

  let latestMs: number | null = null;
  for (const sample of samples) {
    const ts = parseTimestampMs(sample.resetAt);
    if (ts !== null && ts > 0 && (latestMs === null || ts > latestMs)) {
      latestMs = ts;
    }
  }
  return latestMs !== null ? new Date(latestMs).toISOString() : null;
}

/**
 * Count-based aggregation for one window (`rpm` | `tpm` | `rpd`) across active
 * serving accounts. Never averages per-account percentages.
 */
export function aggregateGeminiWindow(
  windowKey: GeminiWindowKey,
  model: string,
  activeSamples: ReadonlyArray<{
    used: number;
    total: number;
    remaining?: number;
    resetAt: string | null | undefined;
  }>
): GeminiAggregatedWindow {
  let usedSum = 0;
  let totalSum = 0;
  let accountsWithCapacity = 0;
  let exhaustedAccountCount = 0;
  const resetInputs: Array<{ remaining: number; resetAt: string | null }> = [];

  for (const sample of activeSamples) {
    const total = toFiniteNonNegative(sample.total);
    const used = toFiniteNonNegative(sample.used);
    const remaining =
      typeof sample.remaining === "number" && Number.isFinite(sample.remaining)
        ? Math.max(0, sample.remaining)
        : Math.max(0, total - used);

    usedSum += used;
    totalSum += total;
    if (remaining > 0) accountsWithCapacity += 1;
    else if (total > 0) exhaustedAccountCount += 1;
    resetInputs.push({ remaining, resetAt: normalizeResetAtIso(sample.resetAt) });
  }

  const remaining = Math.max(0, totalSum - usedSum);
  const remainingPercentage = totalSum > 0 ? clampPercentage((remaining / totalSum) * 100) : 0;

  return {
    name: windowKey,
    displayName: GEMINI_WINDOW_LABELS[windowKey],
    model,
    used: usedSum,
    total: totalSum,
    remaining,
    remainingPercentage,
    resetAt: aggregateGeminiWindowResetAt(resetInputs),
    unlimited: false,
    fractionReported: true,
    quotaSource: GEMINI_AI_STUDIO_QUOTA_SOURCE,
    accountsWithCapacity,
    activeAccountCount: activeSamples.length,
    exhaustedAccountCount,
    exhausted:
      activeSamples.length > 0 && (totalSum > 0 ? remaining === 0 : accountsWithCapacity === 0),
  };
}

/**
 * Extract per-model RPM/TPM/RPD window maps from a single connection's quota
 * entry (supports both multi-model `modelQuotas` and single-model `quotas`).
 */
export function extractConnectionGeminiModelWindows(
  quotaEntry: unknown
): Map<string, Record<GeminiWindowKey, GeminiAccountWindowSnapshot>> {
  const byModel = new Map<string, Partial<Record<GeminiWindowKey, GeminiAccountWindowSnapshot>>>();
  if (!isRecord(quotaEntry)) return new Map();

  const raw = isRecord(quotaEntry.raw) ? quotaEntry.raw : null;

  // 1. Multi-model `modelQuotas` map (preferred when present on cache/live payload)
  const modelQuotasSource = isRecord(quotaEntry.modelQuotas)
    ? quotaEntry.modelQuotas
    : isRecord(raw?.modelQuotas)
      ? raw.modelQuotas
      : null;

  if (modelQuotasSource) {
    for (const [rawModelKey, windowSet] of Object.entries(modelQuotasSource)) {
      const modelId = rawModelKey.trim();
      if (!modelId || !isRecord(windowSet)) continue;
      const extracted = extractWindowMapFromRecord(windowSet);
      if (Object.keys(extracted).length > 0) {
        byModel.set(modelId, extracted);
      }
    }
  }

  // 2. Single-model legacy `quotas` fallback ONLY when `modelQuotas` is absent.
  // When `modelQuotas` is present (including `{}` after catalog-hiding all
  // models), never resurrect filtered models from legacy `quotas`.
  if (!modelQuotasSource) {
    const fallbackModel =
      typeof quotaEntry.model === "string" && quotaEntry.model.trim()
        ? quotaEntry.model.trim()
        : typeof raw?.model === "string" && raw.model.trim()
          ? raw.model.trim()
          : "";

    const quotas = quotaEntry.quotas;
    if (Array.isArray(quotas)) {
      for (const item of quotas) {
        if (!isRecord(item) || typeof item.name !== "string") continue;
        const key = item.name.toLowerCase();
        if (!isGeminiWindowKey(key)) continue;
        const modelId =
          typeof item.model === "string" && item.model.trim() ? item.model.trim() : fallbackModel;
        if (!modelId) continue;
        const snap = normalizeWindowSnapshot(key, item);
        if (!snap) continue;
        const existing = byModel.get(modelId) ?? {};
        if (!existing[key]) {
          existing[key] = snap;
          byModel.set(modelId, existing);
        }
      }
    } else if (isRecord(quotas)) {
      for (const [rawKey, item] of Object.entries(quotas)) {
        const key = rawKey.toLowerCase();
        if (!isGeminiWindowKey(key) || !isRecord(item)) continue;
        const modelId =
          typeof item.model === "string" && item.model.trim() ? item.model.trim() : fallbackModel;
        if (!modelId) continue;
        const snap = normalizeWindowSnapshot(key, item);
        if (!snap) continue;
        const existing = byModel.get(modelId) ?? {};
        if (!existing[key]) {
          existing[key] = snap;
          byModel.set(modelId, existing);
        }
      }
    }
  }

  const finalized = new Map<string, Record<GeminiWindowKey, GeminiAccountWindowSnapshot>>();
  for (const [modelId, partial] of byModel.entries()) {
    const hasPositiveTotal = GEMINI_WINDOW_ORDER.some((k) => (partial[k]?.total ?? 0) > 0);
    if (!hasPositiveTotal) continue;
    finalized.set(modelId, {
      rpm: partial.rpm ?? emptyWindowSnapshot("rpm"),
      tpm: partial.tpm ?? emptyWindowSnapshot("tpm"),
      rpd: partial.rpd ?? emptyWindowSnapshot("rpd"),
    });
  }
  return finalized;
}

function isAccountExhausted(
  windows: Record<GeminiWindowKey, GeminiAccountWindowSnapshot>
): boolean {
  return GEMINI_WINDOW_ORDER.some((key) => {
    const w = windows[key];
    return w.total > 0 && w.remaining === 0;
  });
}

function resolveAccountLabel(conn: JsonRecord): string {
  for (const field of ["name", "displayName", "email", "id"] as const) {
    const value = conn[field];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "Google AI Studio";
}

function lowestWindowRemainingPct(
  windows: Record<GeminiWindowKey, GeminiAccountWindowSnapshot>
): number {
  let lowest = 100;
  for (const key of GEMINI_WINDOW_ORDER) {
    if (windows[key].total > 0) {
      lowest = Math.min(lowest, windows[key].remainingPercentage);
    }
  }
  return lowest;
}

/**
 * Aggregate all Google AI Studio (`gemini`) connections and their per-model
 * windows into at most ONE `GeminiAggregatedModelCard` per in-scope model.
 * Non-gemini connections are ignored.
 */
export function aggregateGeminiModelCards(
  connections: ReadonlyArray<Record<string, unknown>>,
  quotaData: Record<string, unknown>,
  options: AggregateGeminiModelCardsOptions = {}
): GeminiAggregatedModelCard[] {
  const errors = options.errors ?? {};
  const lastRefreshedAt = options.lastRefreshedAt ?? {};

  const buckets = new Map<
    string,
    {
      plan: string;
      accounts: GeminiModelAccountBreakdown[];
      hasStaleData: boolean;
      latestRefreshedMs: number | null;
    }
  >();

  for (const conn of connections) {
    if (!isGeminiAiStudioUsageConnection(conn)) continue;
    const connectionId = typeof conn.id === "string" ? conn.id : "";
    if (!connectionId) continue;

    const entry = quotaData[connectionId];
    const perModel = extractConnectionGeminiModelWindows(entry);
    if (perModel.size === 0) continue;

    const entryRecord = isRecord(entry) ? entry : null;
    const rawRecord = entryRecord && isRecord(entryRecord.raw) ? entryRecord.raw : null;
    const rawPlan = typeof entryRecord?.plan === "string" ? entryRecord.plan.trim() : "";
    const plan = rawPlan && rawPlan.toLowerCase() !== "google ai studio" ? rawPlan : "Free Tier";
    const isActive = conn.isActive !== false;
    const errorVal = errors[connectionId];
    const error = typeof errorVal === "string" && errorVal.trim() ? errorVal.trim() : null;
    const refreshedAt =
      normalizeResetAtIso(lastRefreshedAt[connectionId]) ??
      normalizeResetAtIso(rawRecord?.fetchedAt) ??
      normalizeResetAtIso(entryRecord?.fetchedAt);
    const refreshedMs = parseTimestampMs(refreshedAt);
    const isEntryStale = Boolean(entryRecord?.stale);

    for (const [modelId, windows] of perModel.entries()) {
      let bucket = buckets.get(modelId);
      if (!bucket) {
        bucket = {
          plan,
          accounts: [],
          hasStaleData: false,
          latestRefreshedMs: null,
        };
        buckets.set(modelId, bucket);
      }

      if (isEntryStale) bucket.hasStaleData = true;
      if (
        refreshedMs !== null &&
        (bucket.latestRefreshedMs === null || refreshedMs > bucket.latestRefreshedMs)
      ) {
        bucket.latestRefreshedMs = refreshedMs;
      }

      bucket.accounts.push({
        connectionId,
        name: resolveAccountLabel(conn),
        displayName: typeof conn.displayName === "string" ? conn.displayName : null,
        email: typeof conn.email === "string" ? conn.email : null,
        isActive,
        exhausted: isActive && !error && isAccountExhausted(windows),
        error,
        refreshedAt,
        windows,
        connection: conn,
      });
    }
  }

  const cards: GeminiAggregatedModelCard[] = [];

  for (const [model, bucket] of buckets.entries()) {
    const sortedAccounts = [...bucket.accounts].sort((a, b) => {
      if (a.isActive !== b.isActive) return a.isActive ? -1 : 1;
      const aErr = a.error !== null;
      const bErr = b.error !== null;
      if (aErr !== bErr) return aErr ? 1 : -1;
      if (a.exhausted !== b.exhausted) return a.exhausted ? -1 : 1;
      const pctDiff = lowestWindowRemainingPct(a.windows) - lowestWindowRemainingPct(b.windows);
      if (Math.abs(pctDiff) > 1e-9) return pctDiff;
      const labelDiff = a.name.localeCompare(b.name);
      return labelDiff !== 0 ? labelDiff : a.connectionId.localeCompare(b.connectionId);
    });

    const activeServing = sortedAccounts.filter((acct) => acct.isActive && acct.error === null);
    const exhaustedAccounts = activeServing.filter((acct) => acct.exhausted).length;

    const rpm = aggregateGeminiWindow(
      "rpm",
      model,
      activeServing.map((acct) => acct.windows.rpm)
    );
    const tpm = aggregateGeminiWindow(
      "tpm",
      model,
      activeServing.map((acct) => acct.windows.tpm)
    );
    const rpd = aggregateGeminiWindow(
      "rpd",
      model,
      activeServing.map((acct) => acct.windows.rpd)
    );

    cards.push({
      model,
      provider: GEMINI_AI_STUDIO_PROVIDER_ID,
      plan: bucket.plan,
      activeAccounts: activeServing.length,
      totalAccounts: sortedAccounts.length,
      exhaustedAccounts,
      headerSummary: formatModelAccountsHeader(activeServing.length, sortedAccounts.length),
      windows: [rpm, tpm, rpd],
      windowsByKey: { rpm, tpm, rpd },
      accounts: sortedAccounts,
      latestRefreshedAt:
        bucket.latestRefreshedMs !== null ? new Date(bucket.latestRefreshedMs).toISOString() : null,
      hasStaleData: bucket.hasStaleData,
    });
  }

  cards.sort((a, b) => a.model.localeCompare(b.model));
  return cards;
}

/**
 * Return Gemini connections that do not appear in any aggregated model card's
 * `accounts` list (e.g. initial load, first-refresh error, status/message-only
 * payload, or all models catalog-hidden) so the grid can keep rendering a
 * fallback `QuotaCard` for each of them.
 */
export function getUnrepresentedGeminiConnections<T extends { id?: unknown }>(
  connections: ReadonlyArray<T>,
  cards: ReadonlyArray<Pick<GeminiAggregatedModelCard, "accounts">>
): T[] {
  const represented = new Set<string>();
  for (const card of cards) {
    for (const account of card.accounts) {
      if (account.connectionId) represented.add(account.connectionId);
    }
  }
  return connections.filter((conn) => {
    const id = typeof conn?.id === "string" ? conn.id : "";
    return !id || !represented.has(id);
  });
}
