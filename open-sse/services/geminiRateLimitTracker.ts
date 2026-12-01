/**
 * Per-(connectionId, model) request/token counters and pre-dispatch enforcement
 * for Gemini AI Studio models — tracks RPD (Pacific-day), TPD (Pacific-day tokens),
 * RPM (sliding 60s window), and TPM (sliding 60s prompt-token window).
 *
 * Limit resolution precedence:
 *   1. Explicit per-key opt-out (`rateLimitOptOut: true` or `enforceRateLimits: false`) -> `{ 0, 0, 0, 0 }`
 *   2. Explicit per-connection `rateLimitOverrides` (when positive)
 *   3. Observed 429 synced totals (bounded, TTL-cached self-heal from Phase D)
 *   4. Static `open-sse/config/geminiRateLimits.json` registry (applied in `auto`/`force` mode
 *      for explicitly free and unclassified keys; bypassed for explicitly `paid` keys)
 *
 * Persistence:
 *   Pluggable `GeminiCounterPersistenceAdapter` registered by `src/lib/quota/geminiRateLimitStore.ts`
 *   (SQLite `provider_quota_state` backed, cold-seeded from `usage_history`), keeping `open-sse/`
 *   strictly decoupled from `src/`.
 */

import geminiLimitsData from "../config/geminiRateLimits.json";
import * as quotaUnits from "./geminiQuotaParityHelpers.ts";
import {
  getMsUntilNextPacificMidnight,
  getNextPacificMidnightMs,
  getPacificDateKey,
  getPacificDayStartMs,
  getSyncedModelLimits,
  getTrustedGeminiPreDispatchResponse,
  inheritTrustedGeminiPreDispatchResponse,
  isGeminiPreDispatchRateLimitCode,
  markTrustedGeminiPreDispatchResponse,
  parseGemini429Details,
  resetSyncedLimits,
  type GeminiPreDispatchErrorCode,
  type GeminiQuotaBucket,
  type TrustedGeminiPreDispatchRejection,
} from "./geminiQuotaSelfHeal.ts";
import { admitGeminiTrackerKey, geminiTrackerState } from "./geminiRateLimitTrackerState.ts";

export {
  getMsUntilNextPacificMidnight,
  getNextPacificMidnightMs,
  getPacificDateKey,
  getPacificDayStartMs,
  getTrustedGeminiPreDispatchResponse,
  inheritTrustedGeminiPreDispatchResponse,
  isGeminiPreDispatchRateLimitCode,
  markTrustedGeminiPreDispatchResponse,
  type GeminiPreDispatchErrorCode,
  type GeminiQuotaBucket,
  type TrustedGeminiPreDispatchRejection,
};

export interface GeminiModelRateLimits {
  rpm: number;
  rpd: number;
  tpm: number;
}

export interface GeminiEffectiveRateLimits extends GeminiModelRateLimits {
  tpd: number;
}

export interface GeminiRateLimitOverrides {
  rpm?: number | null;
  rpd?: number | null;
  tpm?: number | null;
  tpd?: number | null;
}

export type GeminiQuotaMetric = "rpd" | "rpm" | "tpm";

export interface GeminiCounterSnapshot {
  dailyRequests: number;
  dailyTokens: number;
  dayStartMs: number;
  dayResetMs: number;
  minuteRequests: number;
  minuteTokens: number;
  minuteWindowStartMs: number;
  minuteWindowResetMs: number;
  minuteRequestTimestamps?: number[];
  minuteTokenSamples?: Array<{ ts: number; tokens: number }>;
}

export interface GeminiCounterPersistenceAdapter {
  loadCounters(
    connectionId: string,
    modelKey: string,
    nowMs: number,
    dayStartMs: number,
    dayResetMs: number
  ): GeminiCounterSnapshot | null;
  persistDelta(params: {
    connectionId: string;
    modelKey: string;
    dailyRequestDelta: number;
    minuteRequestDelta: number;
    tokenDelta: number;
    nowMs: number;
    dayStartMs: number;
    dayResetMs: number;
    limits: GeminiEffectiveRateLimits;
  }): void;
  clearAll?(): void;
}

const GEMINI_RATE_LIMITS: Readonly<Record<string, GeminiModelRateLimits>> = geminiLimitsData;

const SORTED_RATE_LIMIT_ENTRIES: ReadonlyArray<readonly [string, GeminiModelRateLimits]> =
  Object.entries(GEMINI_RATE_LIMITS).sort(([a], [b]) => b.length - a.length);

const DEFAULT_CONNECTION_KEY = "default";
const MINUTE_WINDOW_MS = 60_000;

// ── Per-(connectionId, model) in-memory state ────────────────────────────────
// Anchored on globalThis, capped, and evictable (#51) — see geminiRateLimitTrackerState.ts.
const { dailyCounts, dailyTokenCounts, minuteWindows, tokenWindows, hydratedKeys } =
  geminiTrackerState;

let persistenceAdapter: GeminiCounterPersistenceAdapter | null = null;

export function setGeminiCounterPersistenceAdapter(
  adapter: GeminiCounterPersistenceAdapter | null
): void {
  persistenceAdapter = adapter;
  hydratedKeys.clear();
}

// ── Helpers ──────────────────────────────────────────────────────────────────

function normalizeConnectionKey(connectionId?: string | null): string {
  return typeof connectionId === "string" && connectionId.trim().length > 0
    ? connectionId.trim()
    : DEFAULT_CONNECTION_KEY;
}

function stripModelPrefix(modelId: string): string {
  // Only strip the "gemini/" provider prefix, never "gemini-" which is part
  // of the actual model name (e.g. "gemini-2.5-flash", "gemini-3.5-flash-lite").
  return modelId
    .trim()
    .replace(/^gemini\//, "")
    .trim();
}

export function normalizeLookupKey(modelId: string): string {
  if (!modelId || typeof modelId !== "string") return "";
  return stripModelPrefix(modelId)
    .replace(/^models\//, "")
    .trim();
}

function makeCounterKey(
  modelId: string,
  connectionId?: string | null
): {
  compositeKey: string;
  connKey: string;
  modelKey: string;
} | null {
  const { canonicalKey: modelKey } = lookupEntryWithCanonicalKey(modelId);
  if (!modelKey) return null;
  const connKey = normalizeConnectionKey(connectionId);
  const compositeKey = `${connKey}\0${modelKey}`;
  // Unknown models prune first; only SQLite-restorable keys are ever capped out (#51 r2).
  admitGeminiTrackerKey(compositeKey, hasOwnLimit, persistenceAdapter !== null);
  return { compositeKey, connKey, modelKey };
}

function hasOwnLimit(key: string): boolean {
  return Object.prototype.hasOwnProperty.call(GEMINI_RATE_LIMITS, key);
}

function normalizeLimitValue(value: number | null | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

function normalizeLimits(entry: GeminiModelRateLimits | null): GeminiModelRateLimits {
  if (!entry) {
    return { rpm: 0, rpd: 0, tpm: 0 };
  }
  return {
    rpm: normalizeLimitValue(entry.rpm),
    rpd: normalizeLimitValue(entry.rpd),
    tpm: normalizeLimitValue(entry.tpm),
  };
}

function lookupEntryWithCanonicalKey(modelId: string): {
  entry: GeminiModelRateLimits | null;
  canonicalKey: string;
} {
  const key = normalizeLookupKey(modelId);
  if (!key) return { entry: null, canonicalKey: "" };

  const baseKey = key.replace(/-(?:latest|preview)$/, "");
  if (hasOwnLimit(key)) {
    // When both a GA entry (e.g. "gemini-embedding-2") and its "-preview"/"-latest"
    // variant ("gemini-embedding-2-preview") exist in geminiRateLimits.json, share the
    // GA base key as canonicalKey so variant aliases do not split counters.
    const canonicalKey = baseKey && baseKey !== key && hasOwnLimit(baseKey) ? baseKey : key;
    return { entry: GEMINI_RATE_LIMITS[key], canonicalKey };
  }

  if (baseKey && baseKey !== key && hasOwnLimit(baseKey)) {
    return { entry: GEMINI_RATE_LIMITS[baseKey], canonicalKey: baseKey };
  }

  // Gemini TTS registry IDs include "-preview-tts" (e.g. "gemini-2.5-flash-preview-tts")
  // while geminiRateLimits.json uses "gemini-2.5-flash-tts".
  const ttsBaseKey = key.replace(/-preview(-tts)$/, "$1");
  if (ttsBaseKey && ttsBaseKey !== key && hasOwnLimit(ttsBaseKey)) {
    return { entry: GEMINI_RATE_LIMITS[ttsBaseKey], canonicalKey: ttsBaseKey };
  }

  for (const [knownKey, knownEntry] of SORTED_RATE_LIMIT_ENTRIES) {
    if (key.endsWith(`/${knownKey}`) || knownKey.endsWith(`/${key}`)) {
      return { entry: knownEntry, canonicalKey: knownKey };
    }
  }

  if (baseKey && baseKey !== key) {
    for (const [knownKey, knownEntry] of SORTED_RATE_LIMIT_ENTRIES) {
      if (baseKey.endsWith(`/${knownKey}`) || knownKey.endsWith(`/${baseKey}`)) {
        return { entry: knownEntry, canonicalKey: knownKey };
      }
    }
  }

  return { entry: null, canonicalKey: key };
}

export function resolveCanonicalModelKey(modelId: string): string {
  return lookupEntryWithCanonicalKey(modelId).canonicalKey;
}

export function getModelLimits(modelId: string): GeminiModelRateLimits {
  return normalizeLimits(lookupEntryWithCanonicalKey(modelId).entry);
}

export type GeminiKeyTier = "free" | "paid" | "unknown";

export type GeminiFreeTierEnforcementMode = "auto" | "force" | "off";

export interface GeminiKeyTierSource {
  tier?: string | null;
  billingTier?: string | null;
  billingMode?: string | null;
  plan?: string | null;
  freeTier?: boolean | null;
  freeTierOnly?: boolean | null;
  enforceFreeTierLimits?: boolean | null;
  rateLimitOptOut?: boolean | null;
  enforceRateLimits?: boolean | null;
  providerSpecificData?: Record<string, unknown> | null;
}

export interface GeminiEffectiveLimitOptions {
  connectionId?: string | null;
  rateLimitOverrides?: GeminiRateLimitOverrides | null;
  tier?: GeminiKeyTier | string | null;
  rateLimitOptOut?: boolean | null;
  enforceRateLimits?: boolean | null;
  providerSpecificData?: Record<string, unknown> | null;
  credentials?: GeminiKeyTierSource | null;
  /**
   * When true, include static free-tier defaults from geminiRateLimits.json even
   * when global mode is `"off"` (used for static/heuristic classifiers after
   * upstream 429s; never overrides explicit paid tier or per-key opt-out).
   */
  includeStaticFreeTierLimits?: boolean;
  nowMs?: number;
}

const FREE_TIER_TOKENS = new Set(["free", "free-tier", "free_tier", "freetier", "free tier"]);
const PAID_TIER_TOKENS = new Set([
  "paid",
  "payg",
  "pay-as-you-go",
  "pay_as_you_go",
  "tier1",
  "tier-1",
  "tier_1",
  "tier 1",
  "tier2",
  "tier-2",
  "tier_2",
  "tier 2",
  "tier3",
  "tier-3",
  "tier_3",
  "tier 3",
  "pro",
  "enterprise",
  "unlimited",
  "billed",
]);

function classifyTierToken(raw: unknown): GeminiKeyTier {
  if (typeof raw !== "string") return "unknown";
  const normalized = raw.trim().toLowerCase();
  if (!normalized) return "unknown";
  if (FREE_TIER_TOKENS.has(normalized)) return "free";
  if (PAID_TIER_TOKENS.has(normalized)) return "paid";
  return "unknown";
}

function classifyTierObject(obj: Record<string, unknown> | null | undefined): GeminiKeyTier {
  if (!obj || typeof obj !== "object") return "unknown";
  if (obj.freeTier === false || obj.enforceFreeTierLimits === false) return "paid";
  if (obj.freeTier === true || obj.freeTierOnly === true || obj.enforceFreeTierLimits === true) {
    return "free";
  }
  for (const field of ["billingMode", "billingTier", "tier", "plan"] as const) {
    const resolved = classifyTierToken(obj[field]);
    if (resolved !== "unknown") return resolved;
  }
  return "unknown";
}

function isOptOutObject(obj: Record<string, unknown> | null | undefined): boolean {
  if (!obj || typeof obj !== "object") return false;
  return obj.rateLimitOptOut === true || obj.enforceRateLimits === false;
}

/**
 * Per-key local rate-limit opt-out (Issue #44).
 * When `rateLimitOptOut: true` or `enforceRateLimits: false` is set on options,
 * credentials, or `providerSpecificData`, all local pre-dispatch caps and
 * locally-inferred daily lockouts are bypassed (opt-out wins over overrides,
 * synced limits, and static free-tier defaults).
 */
export function isGeminiRateLimitOptedOut(
  options?: {
    rateLimitOptOut?: boolean | null;
    enforceRateLimits?: boolean | null;
    providerSpecificData?: Record<string, unknown> | null;
    credentials?: GeminiKeyTierSource | null;
  } | null
): boolean {
  if (!options) return false;
  if (options.rateLimitOptOut === true || options.enforceRateLimits === false) {
    return true;
  }
  if (isOptOutObject(options.credentials as Record<string, unknown> | null | undefined)) {
    return true;
  }
  if (isOptOutObject(options.providerSpecificData)) {
    return true;
  }
  if (isOptOutObject(options.credentials?.providerSpecificData)) {
    return true;
  }
  return false;
}

/**
 * Resolve the billing tier of a Gemini connection from explicit tier options,
 * credentials top-level fields, or `providerSpecificData`. Unclassified keys
 * return `"unknown"` (which defaults to static free-tier enforcement in `auto`
 * mode unless explicitly tagged `paid` or opted out via `rateLimitOptOut: true`
 * / `enforceRateLimits: false`).
 */
export function resolveGeminiKeyTier(
  options?: {
    tier?: GeminiKeyTier | string | null;
    providerSpecificData?: Record<string, unknown> | null;
    credentials?: GeminiKeyTierSource | null;
  } | null
): GeminiKeyTier {
  if (!options) return "unknown";

  const directTier = classifyTierToken(options.tier);
  if (directTier !== "unknown") return directTier;

  const credTier = classifyTierObject(
    options.credentials as Record<string, unknown> | null | undefined
  );
  if (credTier !== "unknown") return credTier;

  const explicitPsdTier = classifyTierObject(options.providerSpecificData);
  if (explicitPsdTier !== "unknown") return explicitPsdTier;

  const credPsdTier = classifyTierObject(options.credentials?.providerSpecificData);
  if (credPsdTier !== "unknown") return credPsdTier;

  return "unknown";
}

let freeTierEnforcementModeOverride: GeminiFreeTierEnforcementMode | null = null;

export function setGeminiFreeTierEnforcementMode(mode: GeminiFreeTierEnforcementMode | null): void {
  freeTierEnforcementModeOverride = mode;
}

export function getGeminiFreeTierEnforcementMode(): GeminiFreeTierEnforcementMode {
  if (freeTierEnforcementModeOverride !== null) return freeTierEnforcementModeOverride;
  const raw =
    process.env.OMNIROUTE_GEMINI_FREE_TIER_ENFORCEMENT ?? process.env.GEMINI_FREE_TIER_ENFORCEMENT;
  if (typeof raw === "string") {
    const normalized = raw.trim().toLowerCase();
    if (normalized === "false" || normalized === "0" || normalized === "off") return "off";
    if (
      normalized === "true" ||
      normalized === "1" ||
      normalized === "force" ||
      normalized === "all"
    ) {
      return "force";
    }
  }
  return "auto";
}

export function shouldApplyStaticFreeTierLimits(options?: GeminiEffectiveLimitOptions): boolean {
  if (isGeminiRateLimitOptedOut(options)) return false;
  const keyTier = resolveGeminiKeyTier(options);
  if (keyTier === "paid") return false;
  if (options?.includeStaticFreeTierLimits === true) return true;

  const mode = getGeminiFreeTierEnforcementMode();
  if (mode === "off") return false;
  // In default "auto" mode (and "force"), both explicitly free and unclassified
  // ("unknown") keys enforce static free-tier limits unless explicitly marked
  // paid or opted out per Issue #44.
  return true;
}

/**
 * Resolve effective limits with strict precedence:
 *   per-key opt-out (`rateLimitOptOut` / `enforceRateLimits: false`)
 *   > explicit `rateLimitOverrides`
 *   > observed 429 synced limits
 *   > static `geminiRateLimits.json`
 *
 * Static free-tier limits from `geminiRateLimits.json` apply by default in
 * `auto` and `force` modes for free and unclassified keys. Explicitly `paid`
 * keys bypass static free-tier limits (while still honoring explicit
 * `rateLimitOverrides` and observed 429 synced limits). Explicitly opted-out
 * keys bypass ALL local limits (`{ rpm: 0, rpd: 0, tpm: 0, tpd: 0 }`).
 */
export function getEffectiveModelLimits(
  modelId: string,
  options?: GeminiEffectiveLimitOptions
): GeminiEffectiveRateLimits {
  if (isGeminiRateLimitOptedOut(options)) {
    return { rpm: 0, rpd: 0, tpm: 0, tpd: 0 };
  }
  const nowMs = options?.nowMs ?? Date.now();
  const { entry, canonicalKey } = lookupEntryWithCanonicalKey(modelId);
  const applyStaticFreeTier = shouldApplyStaticFreeTierLimits(options);
  const base = applyStaticFreeTier ? normalizeLimits(entry) : { rpm: 0, rpd: 0, tpm: 0 };
  const result: GeminiEffectiveRateLimits = {
    rpm: base.rpm,
    rpd: base.rpd,
    tpm: base.tpm,
    tpd: 0,
  };

  // Layer 2: observed 429 synced limits (Phase D self-heal) — always honored
  const connId = options?.connectionId ?? null;
  const exactKey = normalizeLookupKey(modelId);
  const syncedCanonical =
    canonicalKey && canonicalKey !== exactKey
      ? getSyncedModelLimits(canonicalKey, connId, nowMs)
      : {};
  const syncedExact = exactKey ? getSyncedModelLimits(exactKey, connId, nowMs) : {};
  const mergedSynced = { ...syncedCanonical, ...syncedExact };

  if (mergedSynced.rpm && mergedSynced.rpm > 0) result.rpm = mergedSynced.rpm;
  if (mergedSynced.rpd && mergedSynced.rpd > 0) result.rpd = mergedSynced.rpd;
  if (mergedSynced.tpm && mergedSynced.tpm > 0) result.tpm = mergedSynced.tpm;
  if (mergedSynced.tpd && mergedSynced.tpd > 0) result.tpd = mergedSynced.tpd;

  // Layer 3: explicit per-connection rateLimitOverrides win when set (> 0)
  const overrides = options?.rateLimitOverrides;
  if (overrides && typeof overrides === "object") {
    const ovRpm = normalizeLimitValue(overrides.rpm);
    const ovRpd = normalizeLimitValue(overrides.rpd);
    const ovTpm = normalizeLimitValue(overrides.tpm);
    const ovTpd = normalizeLimitValue(overrides.tpd);
    if (ovRpm > 0) result.rpm = ovRpm;
    if (ovRpd > 0) result.rpd = ovRpd;
    if (ovTpm > 0) result.tpm = ovTpm;
    if (ovTpd > 0) result.tpd = ovTpd;
  }

  return result;
}

function lookupValue(modelId: string, field: GeminiQuotaMetric): number {
  return getModelLimits(modelId)[field];
}

// ── Persistence hydration & write-through ────────────────────────────────────

function ensureHydrated(
  compositeKey: string,
  connKey: string,
  modelKey: string,
  nowMs: number
): void {
  if (!persistenceAdapter || connKey === DEFAULT_CONNECTION_KEY) return;
  if (hydratedKeys.has(compositeKey)) return;
  hydratedKeys.add(compositeKey);

  try {
    const dayStartMs = getPacificDayStartMs(nowMs);
    const dayResetMs = getNextPacificMidnightMs(nowMs);
    const snapshot = persistenceAdapter.loadCounters(
      connKey,
      modelKey,
      nowMs,
      dayStartMs,
      dayResetMs
    );
    if (!snapshot) return;

    const today = getPacificDateKey(nowMs);
    if (snapshot.dailyRequests > 0) {
      const existing = dailyCounts.get(compositeKey);
      const nextCount =
        existing && existing.date === today
          ? Math.max(existing.count, snapshot.dailyRequests)
          : snapshot.dailyRequests;
      dailyCounts.set(compositeKey, { date: today, count: nextCount });
    }
    if (snapshot.dailyTokens > 0) {
      const existing = dailyTokenCounts.get(compositeKey);
      const nextTokens =
        existing && existing.date === today
          ? Math.max(existing.count, snapshot.dailyTokens)
          : snapshot.dailyTokens;
      dailyTokenCounts.set(compositeKey, { date: today, count: nextTokens });
    }

    const cutoff = nowMs - MINUTE_WINDOW_MS;
    if (snapshot.minuteRequestTimestamps && snapshot.minuteRequestTimestamps.length > 0) {
      const validTs = snapshot.minuteRequestTimestamps
        .filter((ts) => Number.isFinite(ts) && ts >= cutoff && ts <= nowMs + 1000)
        .sort((a, b) => a - b);
      if (validTs.length > 0) {
        minuteWindows.set(compositeKey, validTs);
      }
    } else if (snapshot.minuteRequests > 0 && snapshot.minuteWindowResetMs > nowMs) {
      const syntheticTs = Math.max(cutoff + 1, snapshot.minuteWindowStartMs || nowMs);
      const arr = new Array<number>(snapshot.minuteRequests).fill(syntheticTs);
      minuteWindows.set(compositeKey, arr);
    }

    if (snapshot.minuteTokenSamples && snapshot.minuteTokenSamples.length > 0) {
      const validSamples = snapshot.minuteTokenSamples
        .filter((s) => Number.isFinite(s.ts) && s.ts >= cutoff && s.tokens > 0)
        .sort((a, b) => a.ts - b.ts);
      if (validSamples.length > 0) {
        const flat: number[] = [];
        for (const s of validSamples) {
          flat.push(s.ts, s.tokens);
        }
        tokenWindows.set(compositeKey, flat);
      }
    } else if (snapshot.minuteTokens > 0 && snapshot.minuteWindowResetMs > nowMs) {
      const syntheticTs = Math.max(cutoff + 1, snapshot.minuteWindowStartMs || nowMs);
      tokenWindows.set(compositeKey, [syntheticTs, snapshot.minuteTokens]);
    }
  } catch {
    // Fail-open: persistence read failure must never break request handling
  }
}

function persistCounterDelta(
  connKey: string,
  modelKey: string,
  dailyRequestDelta: number,
  minuteRequestDelta: number,
  tokenDelta: number,
  nowMs: number,
  options?: GeminiEffectiveLimitOptions,
  rawModelId?: string
): void {
  if (!persistenceAdapter || connKey === DEFAULT_CONNECTION_KEY) return;
  try {
    persistenceAdapter.persistDelta({
      connectionId: connKey,
      modelKey,
      dailyRequestDelta,
      minuteRequestDelta,
      tokenDelta,
      nowMs,
      dayStartMs: getPacificDayStartMs(nowMs),
      dayResetMs: getNextPacificMidnightMs(nowMs),
      limits: getEffectiveModelLimits(rawModelId || modelKey, {
        ...options,
        connectionId: connKey,
        nowMs,
      }),
    });
  } catch {
    // Best-effort persistence: never break request flow
  }
}

// ── Pruning helpers ──────────────────────────────────────────────────────────

function pruneMinuteWindow(compositeKey: string, nowMs: number): void {
  const cutoff = nowMs - MINUTE_WINDOW_MS;
  const timestamps = minuteWindows.get(compositeKey);
  if (!timestamps) return;
  let i = 0;
  while (i < timestamps.length && timestamps[i] < cutoff) i++;
  if (i > 0) {
    minuteWindows.set(compositeKey, timestamps.slice(i));
  }
}

function pruneTokenWindow(compositeKey: string, nowMs: number): void {
  const cutoff = nowMs - MINUTE_WINDOW_MS;
  const entries = tokenWindows.get(compositeKey);
  if (!entries) return;
  let i = 0;
  while (i < entries.length && entries[i] < cutoff) i += 2;
  if (i > 0) {
    tokenWindows.set(compositeKey, entries.slice(i));
  }
}

function addDailyRequestInMemory(compositeKey: string, nowMs: number, units = 1): void {
  const today = getPacificDateKey(nowMs);
  const existing = dailyCounts.get(compositeKey);
  if (existing && existing.date === today) {
    existing.count += units;
  } else {
    dailyCounts.set(compositeKey, { date: today, count: units });
  }
}

function removeDailyRequestInMemory(compositeKey: string, dateKey: string, units = 1): void {
  const existing = dailyCounts.get(compositeKey);
  if (existing && existing.date === dateKey && existing.count > 0) {
    existing.count = Math.max(0, existing.count - units);
  }
}

function addMinuteRequestInMemory(compositeKey: string, nowMs: number, units = 1): void {
  pruneMinuteWindow(compositeKey, nowMs);
  const timestamps = minuteWindows.get(compositeKey) ?? [];
  quotaUnits.pushTimestampUnits(timestamps, nowMs, units);
  minuteWindows.set(compositeKey, timestamps);
}

function removeMinuteRequestInMemory(compositeKey: string, reservedTs: number, units = 1): void {
  const timestamps = minuteWindows.get(compositeKey);
  if (timestamps) quotaUnits.removeTimestampUnits(timestamps, reservedTs, units);
}

// ── RPD exports ──────────────────────────────────────────────────────────────

export function getModelRpd(modelId: string): number {
  return lookupValue(modelId, "rpd");
}

export function incrementDailyRequestCount(
  modelId: string,
  connectionId?: string | null,
  nowMs: number = Date.now(),
  options?: GeminiEffectiveLimitOptions,
  units = 1
): void {
  const keyInfo = makeCounterKey(modelId, connectionId);
  if (!keyInfo) return;
  ensureHydrated(keyInfo.compositeKey, keyInfo.connKey, keyInfo.modelKey, nowMs);
  addDailyRequestInMemory(keyInfo.compositeKey, nowMs, units);
  persistCounterDelta(keyInfo.connKey, keyInfo.modelKey, units, 0, 0, nowMs, options, modelId);
}

export function getDailyRequestCount(
  modelId: string,
  connectionId?: string | null,
  nowMs: number = Date.now()
): number {
  const keyInfo = makeCounterKey(modelId, connectionId);
  if (!keyInfo) return 0;
  ensureHydrated(keyInfo.compositeKey, keyInfo.connKey, keyInfo.modelKey, nowMs);
  const today = getPacificDateKey(nowMs);
  const entry = dailyCounts.get(keyInfo.compositeKey);
  if (entry && entry.date === today) return entry.count;
  return 0;
}

export function isRpdExhausted(
  modelId: string,
  connectionId?: string | null,
  overrides?: GeminiRateLimitOverrides | null
): boolean {
  const { rpd } = getEffectiveModelLimits(modelId, {
    connectionId,
    rateLimitOverrides: overrides,
    includeStaticFreeTierLimits: true,
  });
  if (rpd <= 0) return false;
  return getDailyRequestCount(modelId, connectionId) >= rpd;
}

// ── TPD exports ──────────────────────────────────────────────────────────────

export function getDailyTokenCount(
  modelId: string,
  connectionId?: string | null,
  nowMs: number = Date.now()
): number {
  const keyInfo = makeCounterKey(modelId, connectionId);
  if (!keyInfo) return 0;
  ensureHydrated(keyInfo.compositeKey, keyInfo.connKey, keyInfo.modelKey, nowMs);
  const today = getPacificDateKey(nowMs);
  const entry = dailyTokenCounts.get(keyInfo.compositeKey);
  if (entry && entry.date === today) return entry.count;
  return 0;
}

export function isTpdExhausted(
  modelId: string,
  connectionId?: string | null,
  overrides?: GeminiRateLimitOverrides | null
): boolean {
  const { tpd } = getEffectiveModelLimits(modelId, {
    connectionId,
    rateLimitOverrides: overrides,
    includeStaticFreeTierLimits: true,
  });
  if (tpd <= 0) return false;
  return getDailyTokenCount(modelId, connectionId) >= tpd;
}

// ── RPM exports ──────────────────────────────────────────────────────────────

export function getModelRpm(modelId: string): number {
  return lookupValue(modelId, "rpm");
}

export function incrementMinuteRequestCount(
  modelId: string,
  connectionId?: string | null,
  nowMs: number = Date.now(),
  options?: GeminiEffectiveLimitOptions
): void {
  const keyInfo = makeCounterKey(modelId, connectionId);
  if (!keyInfo) return;
  ensureHydrated(keyInfo.compositeKey, keyInfo.connKey, keyInfo.modelKey, nowMs);
  addMinuteRequestInMemory(keyInfo.compositeKey, nowMs);
  persistCounterDelta(keyInfo.connKey, keyInfo.modelKey, 0, 1, 0, nowMs, options, modelId);
}

export function getMinuteRequestCount(
  modelId: string,
  connectionId?: string | null,
  nowMs: number = Date.now()
): number {
  const keyInfo = makeCounterKey(modelId, connectionId);
  if (!keyInfo) return 0;
  ensureHydrated(keyInfo.compositeKey, keyInfo.connKey, keyInfo.modelKey, nowMs);
  pruneMinuteWindow(keyInfo.compositeKey, nowMs);
  return minuteWindows.get(keyInfo.compositeKey)?.length ?? 0;
}

export function isRpmExhausted(
  modelId: string,
  connectionId?: string | null,
  overrides?: GeminiRateLimitOverrides | null
): boolean {
  const { rpm } = getEffectiveModelLimits(modelId, {
    connectionId,
    rateLimitOverrides: overrides,
    includeStaticFreeTierLimits: true,
  });
  if (rpm <= 0) return false;
  return getMinuteRequestCount(modelId, connectionId) >= rpm;
}

// ── TPM exports ──────────────────────────────────────────────────────────────

export function getModelTpm(modelId: string): number {
  return lookupValue(modelId, "tpm");
}

/**
 * Record prompt token consumption for a Gemini (connectionId, model) pair.
 * Feeds both the 60s rolling TPM window and the Pacific-day TPD counter.
 */
export function incrementTokenUsage(
  modelId: string,
  promptTokens: number,
  connectionId?: string | null,
  nowMs: number = Date.now(),
  options?: GeminiEffectiveLimitOptions
): void {
  if (!Number.isFinite(promptTokens) || promptTokens <= 0) return;
  const keyInfo = makeCounterKey(modelId, connectionId);
  if (!keyInfo) return;
  const tokens = Math.floor(promptTokens);
  if (tokens <= 0) return;

  ensureHydrated(keyInfo.compositeKey, keyInfo.connKey, keyInfo.modelKey, nowMs);

  pruneTokenWindow(keyInfo.compositeKey, nowMs);
  const entries = tokenWindows.get(keyInfo.compositeKey) ?? [];
  entries.push(nowMs, tokens);
  tokenWindows.set(keyInfo.compositeKey, entries);

  const today = getPacificDateKey(nowMs);
  const existingDaily = dailyTokenCounts.get(keyInfo.compositeKey);
  if (existingDaily && existingDaily.date === today) {
    existingDaily.count += tokens;
  } else {
    dailyTokenCounts.set(keyInfo.compositeKey, { date: today, count: tokens });
  }

  persistCounterDelta(keyInfo.connKey, keyInfo.modelKey, 0, 0, tokens, nowMs, options, modelId);
}

export function getMinuteTokenCount(
  modelId: string,
  connectionId?: string | null,
  nowMs: number = Date.now()
): number {
  const keyInfo = makeCounterKey(modelId, connectionId);
  if (!keyInfo) return 0;
  ensureHydrated(keyInfo.compositeKey, keyInfo.connKey, keyInfo.modelKey, nowMs);
  pruneTokenWindow(keyInfo.compositeKey, nowMs);
  const entries = tokenWindows.get(keyInfo.compositeKey);
  if (!entries) return 0;
  let total = 0;
  for (let i = 1; i < entries.length; i += 2) {
    total += entries[i];
  }
  return total;
}

export function isTpmExhausted(
  modelId: string,
  connectionId?: string | null,
  overrides?: GeminiRateLimitOverrides | null
): boolean {
  const { tpm } = getEffectiveModelLimits(modelId, {
    connectionId,
    rateLimitOverrides: overrides,
    includeStaticFreeTierLimits: true,
  });
  if (tpm <= 0) return false;
  return getMinuteTokenCount(modelId, connectionId) >= tpm;
}

// ── Pre-dispatch TPM enforcement seam (default-enabled in Phase C) ───────────

let tpmEnforcementOverride: boolean | null = null;

export function setGeminiTpmEnforcementEnabled(enabled: boolean | null): void {
  tpmEnforcementOverride = enabled === null ? null : Boolean(enabled);
}

export function isGeminiTpmEnforcementEnabled(): boolean {
  if (tpmEnforcementOverride !== null) return tpmEnforcementOverride;
  const raw = process.env.OMNIROUTE_GEMINI_TPM_ENFORCEMENT ?? process.env.GEMINI_TPM_ENFORCEMENT;
  if (typeof raw === "string") {
    const normalized = raw.trim().toLowerCase();
    if (normalized === "false" || normalized === "0") return false;
  }
  return true;
}

// ── Pre-dispatch gate evaluation (RPM / TPM / RPD / TPD) ─────────────────────

export interface GeminiPreDispatchLimitCheck {
  allowed: boolean;
  exhaustedBucket?: GeminiQuotaBucket;
  errorCode?: GeminiPreDispatchErrorCode;
  used?: number;
  limit?: number;
  retryAfterMs?: number;
  retryAfterSeconds?: number;
  message?: string;
}

export interface GeminiQuotaReservation {
  compositeKey: string;
  connKey: string;
  modelKey: string;
  rawModelId?: string;
  limitOptions?: GeminiEffectiveLimitOptions;
  reservedAtMs: number;
  reservedDateKey: string;
  units?: number; // request units held (input item count for batched embeddings, #53)
  released: boolean;
}

export interface GeminiPreDispatchReserveResult extends GeminiPreDispatchLimitCheck {
  reservation?: GeminiQuotaReservation;
}

export class GeminiPreDispatchLimitError extends Error {
  readonly limitCheck: GeminiPreDispatchLimitCheck;
  readonly model: string;

  constructor(limitCheck: GeminiPreDispatchLimitCheck, model: string) {
    super(limitCheck.message || `Gemini rate limit reached for ${model}. Please try again later.`);
    this.name = "GeminiPreDispatchLimitError";
    this.limitCheck = limitCheck;
    this.model = model;
  }
}

function getRollingMinuteRetryAfterMs(
  oldestTimestampMs: number | undefined,
  nowMs: number
): number {
  if (typeof oldestTimestampMs === "number" && Number.isFinite(oldestTimestampMs)) {
    const remaining = oldestTimestampMs + MINUTE_WINDOW_MS - nowMs;
    if (remaining > 0) {
      return Math.min(Math.max(remaining, 1_000), MINUTE_WINDOW_MS);
    }
  }
  return MINUTE_WINDOW_MS;
}

export function checkGeminiPreDispatchLimit(
  modelId: string,
  options?: GeminiEffectiveLimitOptions,
  requestUnits = 1
): GeminiPreDispatchLimitCheck {
  const keyInfo = makeCounterKey(modelId, options?.connectionId);
  if (!keyInfo) return { allowed: true };

  const nowMs = options?.nowMs ?? Date.now();
  ensureHydrated(keyInfo.compositeKey, keyInfo.connKey, keyInfo.modelKey, nowMs);

  const limits = getEffectiveModelLimits(modelId, {
    ...options,
    nowMs,
  });

  const today = getPacificDateKey(nowMs);

  // 1. Daily RPD check (longest reset window — next Pacific midnight)
  if (limits.rpd > 0) {
    const entry = dailyCounts.get(keyInfo.compositeKey);
    const used = entry && entry.date === today ? entry.count : 0;
    if (quotaUnits.exceedsRequestLimit(used, requestUnits, limits.rpd)) {
      const retryAfterMs = getMsUntilNextPacificMidnight(nowMs);
      return {
        allowed: false,
        exhaustedBucket: "rpd",
        errorCode: "GEMINI_RPD_EXHAUSTED",
        used,
        limit: limits.rpd,
        retryAfterMs,
        retryAfterSeconds: Math.max(1, Math.ceil(retryAfterMs / 1000)),
        message: `Gemini RPD rate limit reached for ${modelId} (${used}/${limits.rpd}). Please try again after daily reset.`,
      };
    }
  }

  // 2. Daily TPD check (configured via rateLimitOverrides.tpd or synced limit)
  if (limits.tpd > 0) {
    const entry = dailyTokenCounts.get(keyInfo.compositeKey);
    const used = entry && entry.date === today ? entry.count : 0;
    if (used >= limits.tpd) {
      const retryAfterMs = getMsUntilNextPacificMidnight(nowMs);
      return {
        allowed: false,
        exhaustedBucket: "tpd",
        errorCode: "GEMINI_TPD_EXHAUSTED",
        used,
        limit: limits.tpd,
        retryAfterMs,
        retryAfterSeconds: Math.max(1, Math.ceil(retryAfterMs / 1000)),
        message: `Gemini TPD token limit reached for ${modelId} (${used}/${limits.tpd}). Please try again after daily reset.`,
      };
    }
  }

  // 3. Per-minute RPM check (rolling 60s window)
  if (limits.rpm > 0) {
    pruneMinuteWindow(keyInfo.compositeKey, nowMs);
    const timestamps = minuteWindows.get(keyInfo.compositeKey);
    const used = timestamps?.length ?? 0;
    if (quotaUnits.exceedsRequestLimit(used, requestUnits, limits.rpm)) {
      const blockingTs = quotaUnits.findBlockingTimestamp(timestamps, requestUnits, limits.rpm);
      const retryAfterMs = getRollingMinuteRetryAfterMs(blockingTs, nowMs);
      return {
        allowed: false,
        exhaustedBucket: "rpm",
        errorCode: "GEMINI_RPM_EXHAUSTED",
        used,
        limit: limits.rpm,
        retryAfterMs,
        retryAfterSeconds: Math.max(1, Math.ceil(retryAfterMs / 1000)),
        message: `Gemini RPM rate limit reached for ${modelId} (${used}/${limits.rpm}). Please try again later.`,
      };
    }
  }

  // 4. Per-minute TPM check (rolling 60s window, honors opt-out seam)
  if (isGeminiTpmEnforcementEnabled() && limits.tpm > 0) {
    pruneTokenWindow(keyInfo.compositeKey, nowMs);
    const entries = tokenWindows.get(keyInfo.compositeKey);
    let used = 0;
    if (entries) {
      for (let i = 1; i < entries.length; i += 2) {
        used += entries[i];
      }
    }
    if (used >= limits.tpm) {
      const retryAfterMs = getRollingMinuteRetryAfterMs(entries?.[0], nowMs);
      return {
        allowed: false,
        exhaustedBucket: "tpm",
        errorCode: "GEMINI_TPM_EXHAUSTED",
        used,
        limit: limits.tpm,
        retryAfterMs,
        retryAfterSeconds: Math.max(1, Math.ceil(retryAfterMs / 1000)),
        message: `Gemini TPM rate limit reached for ${modelId} (${used}/${limits.tpm}). Please try again later.`,
      };
    }
  }

  return { allowed: true };
}

/**
 * Atomically check Gemini pre-dispatch limits AND reserve `requestUnits` (default 1; batch
 * item count) RPM + RPD slots synchronously before awaiting upstream I/O. Concurrent
 * requests on the same `(connectionId, model)` cannot race into the last remaining slot.
 *
 * Call `releaseGeminiQuotaReservation(res.reservation)` only if the request is
 * aborted or fails synchronously *before* upstream dispatch begins.
 */
export function reserveGeminiPreDispatchLimit(
  modelId: string,
  options?: GeminiEffectiveLimitOptions,
  requestUnits = 1
): GeminiPreDispatchReserveResult {
  const keyInfo = makeCounterKey(modelId, options?.connectionId);
  if (!keyInfo) return { allowed: true };

  const units = quotaUnits.normalizeRequestUnits(requestUnits);
  const nowMs = options?.nowMs ?? Date.now();
  const check = checkGeminiPreDispatchLimit(modelId, { ...options, nowMs }, units);
  if (!check.allowed) {
    return check;
  }

  addDailyRequestInMemory(keyInfo.compositeKey, nowMs, units);
  addMinuteRequestInMemory(keyInfo.compositeKey, nowMs, units);
  persistCounterDelta(keyInfo.connKey, keyInfo.modelKey, units, units, 0, nowMs, options, modelId);

  return {
    allowed: true,
    reservation: {
      compositeKey: keyInfo.compositeKey,
      connKey: keyInfo.connKey,
      modelKey: keyInfo.modelKey,
      rawModelId: modelId,
      limitOptions: options,
      reservedAtMs: nowMs,
      reservedDateKey: getPacificDateKey(nowMs),
      units,
      released: false,
    },
  };
}

/**
 * Roll back an unused pre-dispatch RPM/RPD slot reservation (e.g., if a
 * pre-send abort or synchronous serialization failure prevented upstream I/O).
 */
export function releaseGeminiQuotaReservation(
  reservation: GeminiQuotaReservation | null | undefined
): void {
  if (!reservation || reservation.released) return;
  reservation.released = true;
  const { compositeKey, connKey, modelKey, reservedAtMs, limitOptions, rawModelId } = reservation;
  const units = quotaUnits.normalizeRequestUnits(reservation.units);
  removeDailyRequestInMemory(compositeKey, reservation.reservedDateKey, units);
  removeMinuteRequestInMemory(compositeKey, reservedAtMs, units);
  persistCounterDelta(connKey, modelKey, -units, -units, 0, reservedAtMs, limitOptions, rawModelId);
}

// ── Text-based metric classification ─────────────────────────────────────────

export function classifyGeminiQuotaMetricFromText(
  errorText: string | null | undefined
): GeminiQuotaMetric | null {
  if (!errorText) return null;

  // Prefer structured Google RPC QuotaFailure parsing when JSON details are present
  if (errorText.includes("{") && errorText.includes("QuotaFailure")) {
    const parsed = parseGemini429Details(errorText);
    if (parsed.primaryBucket === "rpd" || parsed.primaryBucket === "tpd") return "rpd";
    if (parsed.primaryBucket === "tpm") return "tpm";
    if (parsed.primaryBucket === "rpm") return "rpm";
  }

  const lower = errorText.toLowerCase();
  if (!lower.includes("generativelanguage.googleapis.com")) return null;
  if (lower.includes("_per_day") || lower.includes("per day") || lower.includes("perday")) {
    return "rpd";
  }
  if (lower.includes("input_token_count") || lower.includes("token_count")) return "tpm";
  if (lower.includes("_requests")) return "rpm";
  return null;
}

// ── Increment both (convenience) ─────────────────────────────────────────────

/** Increment both daily and minute request counters for a Gemini (connectionId, model) pair. */
export function incrementRequestCount(
  modelId: string,
  connectionId?: string | null,
  nowMs: number = Date.now(),
  options?: GeminiEffectiveLimitOptions
): void {
  const keyInfo = makeCounterKey(modelId, connectionId);
  if (!keyInfo) return;
  ensureHydrated(keyInfo.compositeKey, keyInfo.connKey, keyInfo.modelKey, nowMs);
  addDailyRequestInMemory(keyInfo.compositeKey, nowMs);
  addMinuteRequestInMemory(keyInfo.compositeKey, nowMs);
  persistCounterDelta(keyInfo.connKey, keyInfo.modelKey, 1, 1, 0, nowMs, options, modelId);
}

// ── Composite check ──────────────────────────────────────────────────────────

/** Returns true if either RPM or TPM is exhausted for this (connectionId, model). */
export function isMinuteRateExhausted(
  modelId: string,
  connectionId?: string | null,
  overrides?: GeminiRateLimitOverrides | null
): boolean {
  return (
    isRpmExhausted(modelId, connectionId, overrides) ||
    isTpmExhausted(modelId, connectionId, overrides)
  );
}

// ── Reset (testing & restart simulation) ─────────────────────────────────────

/** Clear only in-memory counters (preserving SQLite state) to simulate a process restart. */
export function resetInMemoryCountersOnly(): void {
  dailyCounts.clear();
  dailyTokenCounts.clear();
  minuteWindows.clear();
  tokenWindows.clear();
  hydratedKeys.clear();
}

export function resetCounters(): void {
  resetInMemoryCountersOnly();
  resetSyncedLimits();
}
