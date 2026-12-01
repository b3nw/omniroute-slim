/**
 * usage/gemini-cli.ts — Gemini CLI quota usage fetcher and parser.
 *
 * Interacts with Google Cloud Code Partner API (CCPA) v1internal:retrieveUserQuota
 * to extract model quotas, remaining fractions, and calculate per-tier cost percentages.
 */

import {
  getGlobalSingleton,
  registerMemoryPressureEvictor,
  registerMemoryStoreInspector,
} from "../../utils/heapPressure.ts";
import { parseResetTime, type UsageQuota } from "./quota.ts";
import {
  getGeminiCliAuthHeaders,
  normalizeTierName,
  discoverGeminiCliProjectAndTier,
  type CanonicalTier,
} from "../geminiCliDiscovery.ts";
import {
  getGeminiCliQuotaTier,
  GEMINI_CLI_TIER_DISPLAY_NAMES,
  GEMINI_CLI_TIER_QUOTA_KEYS,
  type GeminiCliQuotaTier,
} from "../geminiCliQuotaTier.ts";

export { getGeminiCliQuotaTier, type GeminiCliQuotaTier };

export interface GeminiCliBucket {
  modelId?: string;
  model_id?: string;
  remainingFraction?: number;
  remaining_fraction?: number;
  resetTime?: string;
  reset_time?: string;
  remainingAmount?: string;
  tokenType?: string;
}

export interface GeminiCliQuotaResponse {
  buckets?: GeminiCliBucket[];
}

export interface UsageSnapshot {
  tier: CanonicalTier;
  tierMaxRpd: number;
  costPerRequestPercent: number;
  models: Record<string, { remainingFraction: number; resetTime?: string }>;
  quotas: Record<string, UsageQuota>;
  plan?: string;
  projectId?: string;
  fetchedAt?: number;
}

const GEMINI_CLI_QUOTA_ENDPOINTS = [
  "https://cloudcode-pa.googleapis.com/v1internal:retrieveUserQuota",
  "https://daily-cloudcode-pa.sandbox.googleapis.com/v1internal:retrieveUserQuota",
] as const;

// #51: keyed on accessToken.slice(0, 16), which rotates hourly — so rotated-out keys are
// unreachable. Anchored on globalThis, capped, pruned on write, and evictable.
const _geminiCliQuotaCache = getGlobalSingleton(
  "omniroute.usage.geminiCliQuota",
  () => new Map<string, { data: UsageSnapshot; fetchedAt: number }>()
);
const _geminiCliQuotaInflight = new Map<string, Promise<UsageSnapshot>>();
const GEMINI_CLI_QUOTA_CACHE_TTL_MS = 60 * 1000; // 1 minute
const GEMINI_CLI_QUOTA_CACHE_MAX_ENTRIES = 256;
registerMemoryPressureEvictor("usage.geminiCliQuota", () => _geminiCliQuotaCache.clear());
registerMemoryStoreInspector("usage.geminiCliQuota", () => ({
  entries: _geminiCliQuotaCache.size,
  cap: GEMINI_CLI_QUOTA_CACHE_MAX_ENTRIES,
}));

function setGeminiCliQuotaCacheEntry(cacheKey: string, data: UsageSnapshot): void {
  const now = Date.now();
  for (const [key, entry] of _geminiCliQuotaCache) {
    if (now - entry.fetchedAt >= GEMINI_CLI_QUOTA_CACHE_TTL_MS) _geminiCliQuotaCache.delete(key);
  }
  _geminiCliQuotaCache.delete(cacheKey);
  while (_geminiCliQuotaCache.size >= GEMINI_CLI_QUOTA_CACHE_MAX_ENTRIES) {
    const oldest = _geminiCliQuotaCache.keys().next().value;
    if (oldest === undefined) break;
    _geminiCliQuotaCache.delete(oldest);
  }
  _geminiCliQuotaCache.set(cacheKey, { data, fetchedAt: now });
}

/**
 * Normalizes a :retrieveUserQuota API response into a structured UsageSnapshot.
 *
 * Cloud Code PA shares the daily request pool (and reset timer) across every
 * model of the same tier, so `quotas` holds one entry per tier
 * (`gemini_cli_pro`, `gemini_cli_flash`, `gemini_cli_flash_lite`) instead of
 * one duplicate card per model. Per-model telemetry stays in `models`.
 */
export function parseGeminiCliQuotaResponse(
  quotaData: GeminiCliQuotaResponse,
  tier: CanonicalTier = "PRO"
): UsageSnapshot {
  const buckets = Array.isArray(quotaData?.buckets) ? quotaData.buckets : [];
  const tierMaxRpd = tier === "ULTRA" ? 2000 : tier === "PRO" ? 1500 : 1000;
  const costPerRequestPercent = 100 / tierMaxRpd;

  const modelUsage: Record<string, { remainingFraction: number; resetTime?: string }> = {};
  const groups = new Map<
    GeminiCliQuotaTier,
    { remainingFraction: number; resetTime?: string; fractionReported: boolean }
  >();

  for (const b of buckets) {
    if (!b || typeof b !== "object") continue;
    const modelId = b.modelId || b.model_id;
    if (!modelId) continue;

    const rawRemaining = b.remainingFraction ?? b.remaining_fraction;
    const fractionReported = typeof rawRemaining === "number" && Number.isFinite(rawRemaining);
    const remainingFraction = fractionReported ? Math.max(0, Math.min(1, rawRemaining)) : 1.0;
    const resetTime = b.resetTime || b.reset_time;

    modelUsage[modelId] = { remainingFraction, resetTime };

    const quotaTier = getGeminiCliQuotaTier(modelId);
    if (!quotaTier) continue;

    // Shared pool: the most-depleted reported bucket is the tier's truth. A
    // bucket without a reported fraction never overrides one that has it.
    const current = groups.get(quotaTier);
    const replaces =
      !current ||
      (fractionReported && !current.fractionReported) ||
      (fractionReported === current.fractionReported &&
        (remainingFraction < current.remainingFraction ||
          (remainingFraction === current.remainingFraction &&
            !current.resetTime &&
            Boolean(resetTime))));
    if (replaces) {
      groups.set(quotaTier, { remainingFraction, resetTime, fractionReported });
    }
  }

  const quotas: Record<string, UsageQuota> = {};
  for (const quotaTier of Object.keys(GEMINI_CLI_TIER_QUOTA_KEYS) as GeminiCliQuotaTier[]) {
    const group = groups.get(quotaTier);
    if (!group) continue;
    const total = tierMaxRpd;
    const remaining = Math.round(total * group.remainingFraction);
    const used = Math.max(0, total - remaining);

    quotas[GEMINI_CLI_TIER_QUOTA_KEYS[quotaTier]] = {
      used,
      total,
      remaining,
      remainingPercentage: group.remainingFraction * 100,
      resetAt: parseResetTime(group.resetTime),
      unlimited: false,
      fractionReported: group.fractionReported,
      quotaSource: "retrieveUserQuota",
      displayName: GEMINI_CLI_TIER_DISPLAY_NAMES[quotaTier],
    };
  }

  return {
    tier,
    tierMaxRpd,
    costPerRequestPercent,
    models: modelUsage,
    quotas,
    plan: tier === "ULTRA" ? "Ultra" : tier === "PRO" ? "Pro" : "Free",
  };
}

/**
 * Fetches real-time quota usage from Cloud Code PA :retrieveUserQuota API for Gemini CLI connections.
 */
export async function fetchGeminiCliUsage(
  connectionOrToken?:
    | string
    | {
        accessToken?: string;
        projectId?: string;
        tier?: string;
        providerSpecificData?: Record<string, unknown>;
        id?: string;
      },
  optionsOrProviderSpecificData?: { forceRefresh?: boolean } | Record<string, unknown>,
  connectionProjectId?: string,
  _connectionId?: string,
  options?: { forceRefresh?: boolean }
): Promise<UsageSnapshot | { message: string }> {
  let accessToken: string | undefined;
  let projectId: string | undefined;
  let rawTier: string | undefined;
  let forceRefresh = false;

  if (typeof connectionOrToken === "string") {
    accessToken = connectionOrToken;
    if (
      optionsOrProviderSpecificData &&
      typeof optionsOrProviderSpecificData === "object" &&
      !("forceRefresh" in optionsOrProviderSpecificData)
    ) {
      const psd = optionsOrProviderSpecificData as Record<string, unknown>;
      projectId = (psd.projectId as string) || connectionProjectId;
      rawTier = (psd.tier as string) || (psd.tierCanonical as string);
    } else {
      projectId = connectionProjectId;
      if (optionsOrProviderSpecificData && "forceRefresh" in optionsOrProviderSpecificData) {
        forceRefresh = optionsOrProviderSpecificData.forceRefresh === true;
      }
    }
    if (options?.forceRefresh) {
      forceRefresh = true;
    }
  } else if (connectionOrToken && typeof connectionOrToken === "object") {
    accessToken = connectionOrToken.accessToken;
    projectId =
      connectionOrToken.projectId || (connectionOrToken.providerSpecificData?.projectId as string);
    rawTier =
      connectionOrToken.tier ||
      (connectionOrToken.providerSpecificData?.tier as string) ||
      (connectionOrToken.providerSpecificData?.tierCanonical as string);
    if (optionsOrProviderSpecificData && "forceRefresh" in optionsOrProviderSpecificData) {
      forceRefresh = optionsOrProviderSpecificData.forceRefresh === true;
    }
  }

  if (!accessToken) {
    return { message: "Gemini CLI access token not available." };
  }

  let canonicalTier: CanonicalTier = normalizeTierName(rawTier);

  let effectiveProjectId = projectId || process.env.GEMINI_CLI_PROJECT_ID;
  if (!effectiveProjectId) {
    try {
      const discovery = await discoverGeminiCliProjectAndTier(accessToken);
      effectiveProjectId = discovery.projectId;
      if (!rawTier) {
        canonicalTier = discovery.tierCanonical;
      }
    } catch {
      // Fall through to try retrieveUserQuota with empty project payload
    }
  }

  const cacheKey = `${accessToken.slice(0, 16)}:${effectiveProjectId || "default"}:${canonicalTier}`;
  if (!forceRefresh) {
    const cached = _geminiCliQuotaCache.get(cacheKey);
    if (cached && Date.now() - cached.fetchedAt < GEMINI_CLI_QUOTA_CACHE_TTL_MS) {
      return cached.data;
    }
  }

  const inflight = _geminiCliQuotaInflight.get(cacheKey);
  if (inflight) return inflight;

  const promise = (async (): Promise<UsageSnapshot> => {
    let response: Response | null = null;
    let lastError: Error | null = null;

    const headers = getGeminiCliAuthHeaders(accessToken!);
    const body = JSON.stringify(effectiveProjectId ? { project: effectiveProjectId } : {});

    for (const endpoint of GEMINI_CLI_QUOTA_ENDPOINTS) {
      try {
        response = await fetch(endpoint, {
          method: "POST",
          headers,
          body,
          signal: AbortSignal.timeout(10000),
        });

        if (response.ok) break;
      } catch (err) {
        lastError = err as Error;
      }
    }

    if (!response || !response.ok) {
      const status = response ? `HTTP ${response.status}` : lastError?.message || "Unknown error";
      throw new Error(`Failed to fetch Gemini CLI user quota: ${status}`);
    }

    const data = (await response.json()) as GeminiCliQuotaResponse;
    const snapshot = parseGeminiCliQuotaResponse(data, canonicalTier);
    snapshot.projectId = effectiveProjectId;
    snapshot.fetchedAt = Date.now();

    setGeminiCliQuotaCacheEntry(cacheKey, snapshot);
    return snapshot;
  })().finally(() => {
    _geminiCliQuotaInflight.delete(cacheKey);
  });

  _geminiCliQuotaInflight.set(cacheKey, promise);

  try {
    return await promise;
  } catch (error) {
    return { message: (error as Error).message };
  }
}

export const getGeminiCliUsage = fetchGeminiCliUsage;
