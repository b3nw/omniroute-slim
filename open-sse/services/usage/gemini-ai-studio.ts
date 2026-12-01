/**
 * usage/gemini-ai-studio.ts — Google AI Studio self-tracked RPM/TPM/RPD usage fetcher.
 *
 * Google AI Studio exposes no upstream quota/usage endpoint for API keys, so
 * OmniRoute self-tracks per-(connectionId, model) requests and tokens from
 * `usage_history` and compares them against the published free-tier limits in
 * `open-sse/config/geminiRateLimits.json` (via `getModelLimits` in
 * `geminiRateLimitTracker.ts`). Visibility-only leaf for the Provider Limits
 * dashboard card — intentionally not enrolled in `services/usage.ts`
 * `USAGE_FETCHER_PROVIDERS`, so it never gates routing.
 *
 * Issue #53 parity with enforcement: window denominators follow
 * `getEffectiveModelLimits` (per-connection `rateLimitOverrides`, observed 429 totals, keyed
 * by the raw model alias the connection actually used), and a confirmed upstream daily-429
 * marker in `provider_quota_state` reports 0 remaining until it expires.
 */

import {
  getEffectiveModelLimits,
  getModelLimits,
  getNextPacificMidnightMs,
  getPacificDayStartMs,
  resolveCanonicalModelKey,
  type GeminiKeyTierSource,
  type GeminiModelRateLimits,
  type GeminiRateLimitOverrides,
} from "../geminiRateLimitTracker.ts";
import { getGlobalSingleton, registerMemoryPressureEvictor } from "../../utils/heapPressure.ts";
import { createQuotaFromUsage, type UsageQuota } from "./quota.ts";
import { pickFirstNonEmptyString, toRecord } from "./scalars.ts";
import {
  GEMINI_AI_STUDIO_CACHE_TTL_MS,
  GEMINI_AI_STUDIO_PROVIDER_ID,
  GEMINI_AI_STUDIO_QUOTA_SOURCE,
} from "@/shared/utils/geminiAiStudioQuota";

type JsonRecord = Record<string, unknown>;

export { GEMINI_AI_STUDIO_QUOTA_SOURCE };
export const GEMINI_AI_STUDIO_PROVIDER = GEMINI_AI_STUDIO_PROVIDER_ID;
export const GEMINI_AI_STUDIO_PLAN = "Free Tier";
export const DEFAULT_GEMINI_AI_STUDIO_MODEL = "gemini-3.5-flash-lite";

const ROLLING_MINUTE_MS = 60_000;
const CACHE_TTL_MS = GEMINI_AI_STUDIO_CACHE_TTL_MS;
const CACHE_MAX_ENTRIES = 256;

export interface GeminiAiStudioUsageOptions {
  forceRefresh?: boolean;
  model?: string;
  now?: Date | number | string;
  nowMs?: number;
}

export interface GeminiAiStudioWindowSet {
  rpm: UsageQuota;
  tpm: UsageQuota;
  rpd: UsageQuota;
}

export interface GeminiAiStudioUsageResult {
  plan?: string;
  model?: string;
  message?: string;
  quotas?: GeminiAiStudioWindowSet;
  /** All active in-scope models for this connection, keyed by canonical model ID. */
  modelQuotas?: Record<string, GeminiAiStudioWindowSet>;
}

// Anchored so sibling route chunks share one cache — and one evictor target (#51).
const usageCache = getGlobalSingleton(
  "omniroute.usage.geminiAiStudio",
  () => new Map<string, { expiresAt: number; result: GeminiAiStudioUsageResult }>()
);
registerMemoryPressureEvictor("usage.geminiAiStudio", () => usageCache.clear());

export function resetGeminiAiStudioUsageCacheForTests(): void {
  usageCache.clear();
}

/**
 * Normalize a Gemini AI Studio model ID to its canonical key in
 * `open-sse/config/geminiRateLimits.json`. Delegates to the tracker's
 * `resolveCanonicalModelKey` so Provider Limits groups usage into exactly the
 * buckets pre-dispatch enforcement counts against (e.g. `gemini-embedding-2` +
 * `gemini-embedding-2-preview`, `gemini-2.5-flash-preview-tts` -> `-tts`).
 */
export function normalizeGeminiAiStudioModelId(modelId: string): string {
  return resolveCanonicalModelKey(modelId);
}

function hasPositiveLimits(limits: GeminiModelRateLimits): boolean {
  return limits.rpm > 0 && limits.tpm > 0 && limits.rpd > 0;
}

/**
 * Displayed denominators match pre-dispatch enforcement: the per-window
 * `getEffectiveModelLimits` value (same connection inputs the embeddings/chat gates
 * pass), falling back to the static free-tier value where enforcement sets no limit
 * (explicit opt-out, paid key, enforcement mode `off`).
 */
function resolveDisplayLimits(
  modelId: string,
  staticLimits: GeminiModelRateLimits,
  connectionId: string,
  connection: JsonRecord | null | undefined,
  nowMs: number
): GeminiModelRateLimits {
  const conn = toRecord(connection);
  const effective = getEffectiveModelLimits(modelId, {
    connectionId,
    rateLimitOverrides: (conn.rateLimitOverrides as GeminiRateLimitOverrides | null) ?? null,
    credentials: conn as GeminiKeyTierSource,
    nowMs,
  });
  return {
    rpm: effective.rpm > 0 ? effective.rpm : staticLimits.rpm,
    tpm: effective.tpm > 0 ? effective.tpm : staticLimits.tpm,
    rpd: effective.rpd > 0 ? effective.rpd : staticLimits.rpd,
  };
}

/** Canonical model keys with an active confirmed upstream daily-429 marker. */
async function loadDailyLockedModels(connectionId: string, nowMs: number): Promise<Set<string>> {
  try {
    const { listGeminiDailyQuotaLockouts } = await import("@/lib/quota/providerQuotaState");
    return new Set(listGeminiDailyQuotaLockouts([connectionId], nowMs).map((row) => row.modelKey));
  } catch {
    return new Set();
  }
}

function resolveNowMs(options?: GeminiAiStudioUsageOptions): { nowMs: number; explicit: boolean } {
  if (typeof options?.nowMs === "number" && Number.isFinite(options.nowMs)) {
    return { nowMs: options.nowMs, explicit: true };
  }
  if (options?.now !== undefined) {
    if (options.now instanceof Date && Number.isFinite(options.now.getTime())) {
      return { nowMs: options.now.getTime(), explicit: true };
    }
    if (typeof options.now === "number" && Number.isFinite(options.now)) {
      return { nowMs: options.now, explicit: true };
    }
    if (typeof options.now === "string") {
      const parsed = Date.parse(options.now);
      if (Number.isFinite(parsed)) {
        return { nowMs: parsed, explicit: true };
      }
    }
  }
  return { nowMs: Date.now(), explicit: false };
}

function extractExplicitModel(
  connection: JsonRecord | null | undefined,
  options?: GeminiAiStudioUsageOptions
): string | undefined {
  const conn = toRecord(connection);
  const psd = toRecord(conn.providerSpecificData);
  return pickFirstNonEmptyString(
    options?.model,
    conn.requestedModel,
    conn.model,
    conn.defaultModel,
    psd.model,
    psd.defaultModel
  );
}

function makeCacheKey(connectionId: string, model: string): string {
  return `${connectionId}\0${model}`;
}

function readCache(key: string, nowMs: number): GeminiAiStudioUsageResult | null {
  const entry = usageCache.get(key);
  if (entry && entry.expiresAt > nowMs) return structuredClone(entry.result);
  if (entry) usageCache.delete(key);
  return null;
}

function writeCache(key: string, result: GeminiAiStudioUsageResult, nowMs: number): void {
  usageCache.delete(key);
  const oldest = usageCache.keys().next().value;
  if (usageCache.size >= CACHE_MAX_ENTRIES && oldest !== undefined) usageCache.delete(oldest);
  usageCache.set(key, { expiresAt: nowMs + CACHE_TTL_MS, result: structuredClone(result) });
}

function buildQuotaWindow(
  used: number,
  total: number,
  resetAt: string | null,
  displayName: "RPM" | "TPM" | "RPD",
  model: string
): UsageQuota {
  return {
    ...createQuotaFromUsage(used, total, resetAt),
    displayName,
    model,
    fractionReported: true,
    quotaSource: GEMINI_AI_STUDIO_QUOTA_SOURCE,
  };
}

/**
 * Compute self-tracked Google AI Studio RPM/TPM/RPD usage windows for a
 * `(connectionId, model)` pair from `usage_history`.
 */
export async function getGeminiAiStudioUsage(
  connectionId: string,
  connection?: JsonRecord | null,
  options?: GeminiAiStudioUsageOptions
): Promise<GeminiAiStudioUsageResult> {
  const trimmedConnectionId = typeof connectionId === "string" ? connectionId.trim() : "";
  if (!trimmedConnectionId) {
    return { message: "Google AI Studio: connection id unavailable for usage tracking." };
  }

  try {
    const { nowMs, explicit: hasExplicitNow } = resolveNowMs(options);
    const { getConnectionWindowUsageByModel, getRecentModelsForConnection } =
      await import("@/lib/usage/usageStats");

    const explicitModel = extractExplicitModel(connection, options);
    let resolvedModel = "";
    let limits: GeminiModelRateLimits = { rpm: 0, rpd: 0, tpm: 0 };
    const recentInScopeModels = new Map<string, GeminiModelRateLimits>();
    // Raw model identity per canonical bucket (explicit model, else most recently used alias):
    // observed 429 limits can be cached under a `-preview` alias, and enforcement honors them.
    const rawModelByCanonical = new Map<string, string>();
    const noteRawModel = (canonical: string, raw: string) => {
      if (canonical && raw && !rawModelByCanonical.has(canonical)) {
        rawModelByCanonical.set(canonical, raw);
      }
    };

    if (explicitModel) {
      resolvedModel = normalizeGeminiAiStudioModelId(explicitModel);
      noteRawModel(resolvedModel, explicitModel);
      limits = getModelLimits(explicitModel);
      if (!resolvedModel || !hasPositiveLimits(limits)) {
        return {
          plan: GEMINI_AI_STUDIO_PLAN,
          message: `Google AI Studio: no free-tier RPM/TPM/RPD limits configured for model "${resolvedModel || explicitModel}".`,
        };
      }
    } else {
      const recentModels = getRecentModelsForConnection(
        GEMINI_AI_STUDIO_PROVIDER,
        trimmedConnectionId,
        { maxTimestampMs: nowMs }
      );
      for (const candidate of recentModels) {
        const canonical = normalizeGeminiAiStudioModelId(candidate);
        noteRawModel(canonical, candidate);
        if (!canonical || recentInScopeModels.has(canonical)) continue;
        const candidateLimits = getModelLimits(canonical);
        if (!hasPositiveLimits(candidateLimits)) continue;
        recentInScopeModels.set(canonical, candidateLimits);
        if (!resolvedModel) {
          resolvedModel = canonical;
          limits = candidateLimits;
        }
      }
      if (!resolvedModel) {
        resolvedModel = DEFAULT_GEMINI_AI_STUDIO_MODEL;
        limits = getModelLimits(resolvedModel);
      }
    }

    const cacheKey = makeCacheKey(trimmedConnectionId, resolvedModel);
    if (!hasExplicitNow && options?.forceRefresh !== true) {
      const cached = readCache(cacheKey, nowMs);
      if (cached) return cached;
    }

    const minuteStartMs = nowMs - ROLLING_MINUTE_MS;
    const dayStartMs = getPacificDayStartMs(nowMs);
    const dayResetAt = new Date(getNextPacificMidnightMs(nowMs)).toISOString();

    const rows = getConnectionWindowUsageByModel(GEMINI_AI_STUDIO_PROVIDER, trimmedConnectionId, {
      minuteStartMs,
      dayStartMs,
      nowMs,
    });

    interface ModelWindowAccumulator {
      rpmRequests: number;
      tpmTokens: number;
      rpdRequests: number;
      oldestRpmTimestampMs: number | null;
      oldestTpmTimestampMs: number | null;
    }

    const byModel = new Map<string, ModelWindowAccumulator>();
    for (const row of rows) {
      const canonical = normalizeGeminiAiStudioModelId(row.model);
      if (!canonical) continue;
      if (
        canonical !== resolvedModel &&
        (explicitModel || !hasPositiveLimits(getModelLimits(canonical)))
      ) {
        continue;
      }
      noteRawModel(canonical, row.model);
      let acc = byModel.get(canonical);
      if (!acc) {
        acc = {
          rpmRequests: 0,
          tpmTokens: 0,
          rpdRequests: 0,
          oldestRpmTimestampMs: null,
          oldestTpmTimestampMs: null,
        };
        byModel.set(canonical, acc);
      }
      acc.rpmRequests += row.rpmRequests;
      acc.tpmTokens += row.tpmTokens;
      acc.rpdRequests += row.rpdRequests;
      if (
        row.oldestRpmTimestampMs !== null &&
        (acc.oldestRpmTimestampMs === null || row.oldestRpmTimestampMs < acc.oldestRpmTimestampMs)
      ) {
        acc.oldestRpmTimestampMs = row.oldestRpmTimestampMs;
      }
      if (
        row.oldestTpmTimestampMs !== null &&
        (acc.oldestTpmTimestampMs === null || row.oldestTpmTimestampMs < acc.oldestTpmTimestampMs)
      ) {
        acc.oldestTpmTimestampMs = row.oldestTpmTimestampMs;
      }
    }

    const dailyLockedModels = await loadDailyLockedModels(trimmedConnectionId, nowMs);
    const buildWindowSet = (
      canonicalModel: string,
      acc: ModelWindowAccumulator | undefined,
      staticLimits: GeminiModelRateLimits
    ): GeminiAiStudioWindowSet => {
      const modelLimits = resolveDisplayLimits(
        rawModelByCanonical.get(canonicalModel) ?? canonicalModel,
        staticLimits,
        trimmedConnectionId,
        connection,
        nowMs
      );
      const rpmRequests = acc?.rpmRequests ?? 0;
      const tpmTokens = acc?.tpmTokens ?? 0;
      // A confirmed upstream daily 429 means 0 left until reset, whatever usage_history
      // counted locally.
      const rpdRequests = dailyLockedModels.has(canonicalModel)
        ? Math.max(acc?.rpdRequests ?? 0, modelLimits.rpd)
        : (acc?.rpdRequests ?? 0);
      const rpmResetAt =
        rpmRequests > 0 &&
        acc?.oldestRpmTimestampMs !== null &&
        acc?.oldestRpmTimestampMs !== undefined
          ? new Date(acc.oldestRpmTimestampMs + ROLLING_MINUTE_MS).toISOString()
          : null;
      const tpmResetAt =
        tpmTokens > 0 &&
        acc?.oldestTpmTimestampMs !== null &&
        acc?.oldestTpmTimestampMs !== undefined
          ? new Date(acc.oldestTpmTimestampMs + ROLLING_MINUTE_MS).toISOString()
          : null;
      return {
        rpm: buildQuotaWindow(rpmRequests, modelLimits.rpm, rpmResetAt, "RPM", canonicalModel),
        tpm: buildQuotaWindow(tpmTokens, modelLimits.tpm, tpmResetAt, "TPM", canonicalModel),
        rpd: buildQuotaWindow(rpdRequests, modelLimits.rpd, dayResetAt, "RPD", canonicalModel),
      };
    };

    const primaryQuotas = buildWindowSet(resolvedModel, byModel.get(resolvedModel), limits);
    const modelQuotas: Record<string, GeminiAiStudioWindowSet> = {
      [resolvedModel]: primaryQuotas,
    };
    if (!explicitModel) {
      for (const [canonical, acc] of byModel.entries()) {
        if (canonical === resolvedModel) continue;
        const modelLimits = getModelLimits(canonical);
        if (!hasPositiveLimits(modelLimits)) continue;
        modelQuotas[canonical] = buildWindowSet(canonical, acc, modelLimits);
      }
      // Retain historically used in-scope models after Pacific daily reset so idle
      // accounts stay counted in aggregated per-model pool capacity.
      for (const [canonical, modelLimits] of recentInScopeModels.entries()) {
        if (canonical === resolvedModel || canonical in modelQuotas) continue;
        modelQuotas[canonical] = buildWindowSet(canonical, byModel.get(canonical), modelLimits);
      }
      // Project siblings co-locked by a daily 429 may not have used the model yet today.
      for (const canonical of dailyLockedModels) {
        const modelLimits = getModelLimits(canonical);
        if (canonical in modelQuotas || !hasPositiveLimits(modelLimits)) continue;
        modelQuotas[canonical] = buildWindowSet(canonical, byModel.get(canonical), modelLimits);
      }
    }

    const result: GeminiAiStudioUsageResult = {
      plan: GEMINI_AI_STUDIO_PLAN,
      model: resolvedModel,
      quotas: primaryQuotas,
      modelQuotas,
    };

    if (!hasExplicitNow) {
      writeCache(cacheKey, result, nowMs);
    }

    return structuredClone(result);
  } catch (error) {
    return {
      message: `Google AI Studio usage tracking error: ${(error as Error).message}`,
    };
  }
}
