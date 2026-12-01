/**
 * geminiDailyLockout.ts — durable Google AI Studio (`gemini`) daily-quota lockouts (Issue #53).
 *
 * Per-model lockouts in accountFallback are in-memory only, and Google applies free-tier
 * limits per GCP project, not per API key. On a confirmed upstream daily 429 this module:
 *  1. writes a dedicated `(connection, canonical model)` daily-lockout marker row in SQLite
 *     `provider_quota_state` (independent of any local RPD cap), so the lockout survives a
 *     process restart and the Provider Limits card shows 0 remaining;
 *  2. saturates the RPD counter where the key enforces a positive RPD cap, so pre-dispatch
 *     blocks until Pacific midnight;
 *  3. co-locks every active gemini connection grouped into the same GCP project (the
 *     connection `projectId` column or `providerSpecificData.projectId`) and does 1–2 for them.
 * `rehydrateGeminiDailyLockouts` re-arms the in-memory model lockouts from those markers the
 * first time credentials are selected after boot. A counter that merely reached its local
 * cap (no upstream 429) writes no marker and never re-arms a lockout.
 */

import {
  buildGeminiFallbackLimitOptions,
  isGeminiCredentialProvider,
} from "@/lib/providers/gemini";
import {
  listGeminiDailyQuotaLockouts,
  markGeminiDailyQuotaExhausted,
} from "@/lib/quota/providerQuotaState";
// Importing the store also registers the SQLite counter persistence adapter.
import { saturateGeminiRpdRow } from "@/lib/quota/geminiRateLimitStore";
import { lockModel } from "@omniroute/open-sse/services/accountFallback.ts";
import {
  getDailyRequestCount,
  getEffectiveModelLimits,
  getMsUntilNextPacificMidnight,
  incrementDailyRequestCount,
  resolveCanonicalModelKey,
  type GeminiEffectiveLimitOptions,
} from "@omniroute/open-sse/services/geminiRateLimitTracker.ts";

export interface GeminiLockoutConnection {
  id: string;
  isActive?: boolean | null;
  projectId?: string | null;
  rateLimitOverrides?: Record<string, number> | null;
  providerSpecificData?: Record<string, unknown> | null;
}

export interface GeminiDailyFallbackSignal {
  dailyQuotaExhausted?: boolean;
  usedUpstreamRetryHint?: boolean;
  cooldownMs?: number;
}

const QUOTA_EXHAUSTED = "quota_exhausted";
const rehydratedConnectionIds = new Set<string>();

/** GCP project a gemini connection bills against, or null when it is not grouped. */
export function resolveGeminiQuotaProjectId(
  conn: GeminiLockoutConnection | null | undefined
): string | null {
  for (const value of [conn?.projectId, conn?.providerSpecificData?.projectId]) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return null;
}

/** Active gemini connections sharing `connectionId`'s GCP project (excluding itself). */
export function findGeminiProjectSiblings(
  connections: ReadonlyArray<GeminiLockoutConnection>,
  connectionId: string
): GeminiLockoutConnection[] {
  const projectId = resolveGeminiQuotaProjectId(connections.find((c) => c.id === connectionId));
  if (!projectId) return [];
  return connections.filter(
    (c) =>
      c.id !== connectionId && c.isActive !== false && resolveGeminiQuotaProjectId(c) === projectId
  );
}

/**
 * Saturate the Pacific-day RPD counter of `(connectionId, canonical model)` in tracker memory
 * (pre-dispatch blocks until Pacific midnight) and in the persisted `provider_quota_state` row
 * (survives restarts). Returns the saturated limit, or 0 when the key has no positive RPD
 * limit (explicit opt-out / paid key without overrides) and nothing was written.
 */
export function saturateGeminiDailyRequests(
  model: string,
  connectionId: string,
  nowMs: number = Date.now(),
  options?: GeminiEffectiveLimitOptions
): number {
  const limitOptions = { ...options, connectionId, includeStaticFreeTierLimits: true, nowMs };
  const { rpd } = getEffectiveModelLimits(model, limitOptions);
  const modelKey = resolveCanonicalModelKey(model);
  if (rpd <= 0 || !modelKey) return 0;
  const missing = rpd - getDailyRequestCount(model, connectionId, nowMs);
  if (missing > 0) incrementDailyRequestCount(model, connectionId, nowMs, options, missing);
  saturateGeminiRpdRow(connectionId, modelKey, rpd, nowMs);
  return rpd;
}

/**
 * Persist a confirmed upstream daily 429 — a daily QuotaFailure/metric parsed from Google's
 * body (`usedUpstreamRetryHint`), never a locally inferred exhaustion. Marks + saturates the
 * failing connection and locks + marks + saturates its project siblings for the same window
 * (`cooldownMs`, else the daily fallback cooldown, else until Pacific midnight). The marker
 * is written even when a key has no positive local RPD cap (opt-out / paid / unknown model).
 * Returns the co-locked sibling connection ids. Best-effort: never throws.
 */
export function persistGeminiDailyQuotaLockout(params: {
  provider: string | null | undefined;
  connectionId: string;
  model: string | null | undefined;
  connections: ReadonlyArray<GeminiLockoutConnection>;
  fallbackResult: GeminiDailyFallbackSignal;
  cooldownMs?: number;
}): string[] {
  const { provider, connectionId, model, connections, fallbackResult } = params;
  if (!isGeminiCredentialProvider(provider) || !model) return [];
  if (
    fallbackResult.dailyQuotaExhausted !== true ||
    fallbackResult.usedUpstreamRetryHint !== true
  ) {
    return [];
  }
  try {
    const nowMs = Date.now();
    const cooldownMs =
      [params.cooldownMs, fallbackResult.cooldownMs].find(
        (ms): ms is number => typeof ms === "number" && ms > 0
      ) ?? getMsUntilNextPacificMidnight(nowMs);
    const modelKey = resolveCanonicalModelKey(model);
    const markExhausted = (id: string, conn: GeminiLockoutConnection | undefined) => {
      markGeminiDailyQuotaExhausted(id, modelKey, nowMs + cooldownMs, nowMs);
      saturateGeminiDailyRequests(
        model,
        id,
        nowMs,
        buildGeminiFallbackLimitOptions(provider, id, conn) ?? undefined
      );
    };
    markExhausted(
      connectionId,
      connections.find((c) => c.id === connectionId)
    );
    const siblings = findGeminiProjectSiblings(connections, connectionId);
    for (const sibling of siblings) {
      lockModel("gemini", sibling.id, model, QUOTA_EXHAUSTED, cooldownMs);
      markExhausted(sibling.id, sibling);
    }
    return siblings.map((sibling) => sibling.id);
  } catch {
    return [];
  }
}

/**
 * Re-arm in-memory gemini model lockouts from still-active confirmed daily-429 markers in
 * `provider_quota_state`. Runs once per connection per process, so a restart cannot wipe a
 * daily lockout. Fail-open.
 */
export function rehydrateGeminiDailyLockouts(
  provider: string,
  connections: ReadonlyArray<{ id: string }>
): void {
  if (!isGeminiCredentialProvider(provider)) return;
  const pending = connections
    .map((conn) => conn.id)
    .filter((id) => id && !rehydratedConnectionIds.has(id));
  if (pending.length === 0) return;
  try {
    const nowMs = Date.now();
    const rows = listGeminiDailyQuotaLockouts(pending, nowMs);
    for (const id of pending) rehydratedConnectionIds.add(id);
    for (const row of rows) {
      const remainingMs = row.windowReset - nowMs;
      lockModel("gemini", row.connectionId, row.modelKey, QUOTA_EXHAUSTED, remainingMs);
    }
  } catch {
    // Fail-open: rehydration must never break credential selection
  }
}

/** Forget which connections were rehydrated (tests simulating a process restart). */
export function resetGeminiDailyLockoutRehydration(): void {
  rehydratedConnectionIds.clear();
}
