/**
 * informationalQuotaSources.ts — the single source of truth for recognizing
 * informational-only quota/balance providers and windows (Kilo Code profile
 * balance, InferX billing summary, Mistral Vibe / API Studio monthly budget,
 * and self-tracked local usage-history estimates such as Google AI Studio).
 *
 * INVARIANT: informational balances and local usage estimates must never gate
 * routing. `exhausted` must be structurally unreachable from an informational
 * payload on EVERY cache write path, so this predicate set is consumed by all
 * three boundaries — `src/lib/usage/providerLimits.ts`, `src/domain/quotaCache.ts`
 * and `src/lib/quota/saturationSignals.ts` — instead of each re-deriving its own
 * copy (which is how the background-refresh path drifted from the
 * provider-limits path).
 *
 * Detection is payload/marker based, never keyed on `connectionId` and never on
 * a `remainingPercentage` threshold: the same 0% shape can arrive without a
 * connection snapshot, and a magic threshold would start gating routing the
 * moment a balance or local estimate sat at zero.
 *
 * Kept dependency-free (all marker modules are leaves) so the dashboard, the
 * server layer and open-sse can all import it without an ESM cycle.
 */

import {
  GEMINI_AI_STUDIO_QUOTA_SOURCE,
  isGeminiAiStudioUsageConnection,
} from "@/shared/utils/geminiAiStudioQuota";
import { INFERX_QUOTA_SOURCE, isInferxUsageConnection } from "@/shared/utils/inferxConnection";
import { KILOCODE_QUOTA_SOURCE, isKilocodeUsageConnection } from "@/shared/utils/kilocodeBalance";
import { MISTRAL_QUOTA_SOURCE, isMistralUsageConnection } from "@/shared/utils/mistralQuota";

const INFORMATIONAL_QUOTA_SOURCES: ReadonlySet<unknown> = new Set([
  KILOCODE_QUOTA_SOURCE,
  INFERX_QUOTA_SOURCE,
  MISTRAL_QUOTA_SOURCE,
  GEMINI_AI_STUDIO_QUOTA_SOURCE,
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/**
 * True when a provider/connection pair is an informational-only quota/balance
 * provider. The connection form covers InferX behind a dynamic
 * `openai-compatible-*` node id. Mistral and Google AI Studio (`gemini`) match
 * case-insensitively by provider id.
 */
export function isInformationalCreditProvider(
  provider: string | null | undefined,
  connection?: Record<string, unknown> | null
): boolean {
  if (
    connection &&
    (isInferxUsageConnection(connection) ||
      isKilocodeUsageConnection(connection) ||
      isMistralUsageConnection(connection) ||
      isGeminiAiStudioUsageConnection(connection))
  ) {
    return true;
  }
  if (!provider) return false;
  const providerOnly = { provider };
  return (
    isInferxUsageConnection(providerOnly) ||
    isKilocodeUsageConnection(providerOnly) ||
    isMistralUsageConnection(providerOnly) ||
    isGeminiAiStudioUsageConnection(providerOnly)
  );
}

/** True when a quota window carries an informational credit-balance marker. */
export function isInformationalQuotaWindow(quota: unknown): boolean {
  if (!isRecord(quota)) return false;
  return INFORMATIONAL_QUOTA_SOURCES.has(quota.quotaSource);
}

/**
 * True when `rawQuotas` is a non-empty record and EVERY window is an
 * informational credit window. A mixed payload (a real quota window alongside a
 * credit row) is not informational: the real windows must still reach the cache.
 */
export function hasOnlyInformationalQuotas(
  rawQuotas: Record<string, unknown> | null | undefined
): boolean {
  if (!isRecord(rawQuotas)) return false;
  const windows = Object.values(rawQuotas);
  return windows.length > 0 && windows.every(isInformationalQuotaWindow);
}

/** The routing-relevant subset of `rawQuotas` (informational credit windows removed). */
export function routingQuotaWindows<T>(
  rawQuotas: Record<string, T> | null | undefined
): Record<string, T> {
  const routing: Record<string, T> = {};
  if (!isRecord(rawQuotas)) return routing;
  for (const [windowKey, quotaInfo] of Object.entries(rawQuotas)) {
    if (!isInformationalQuotaWindow(quotaInfo)) routing[windowKey] = quotaInfo;
  }
  return routing;
}

/**
 * True when a usage result is an informational credit balance rather than a
 * saturation/quota signal (recognized by its `plan` or `quotaSource` marker).
 */
export function isInformationalCreditResult(result: unknown): boolean {
  if (!isRecord(result)) return false;
  const quotas = result.quotas;
  if (!isRecord(quotas)) return false;
  return Object.values(quotas).some(isInformationalQuotaWindow);
}
