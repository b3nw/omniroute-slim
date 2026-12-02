import type { ProviderLimitsCacheEntry } from "@/lib/db/providerLimits";
import { sanitizeProviderBillingStatus } from "@/shared/utils/providerBilling";
import { GROK_BUILD_ADDITIONAL_CREDITS_URL } from "@/shared/utils/grokBilling";

const GROK_CLI_PROVIDER = "grok-cli";

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function hasUsableCachedData(cache: ProviderLimitsCacheEntry | null | undefined): boolean {
  return Boolean(cache?.billing || (cache?.quotas && Object.keys(cache.quotas).length > 0));
}

export function toProviderLimitsCacheEntry(
  usage: JsonRecord,
  source: string,
  fetchedAt = new Date().toISOString()
): ProviderLimitsCacheEntry {
  const bankedResetCredits = Number(usage.bankedResetCredits);
  const model =
    typeof usage.model === "string" && usage.model.trim() ? usage.model.trim() : undefined;
  let modelQuotas: Record<string, JsonRecord> | undefined;
  if (isRecord(usage.modelQuotas)) {
    const cleaned: Record<string, JsonRecord> = {};
    for (const [k, v] of Object.entries(usage.modelQuotas)) {
      if (k.trim() && isRecord(v)) cleaned[k.trim()] = v;
    }
    if (Object.keys(cleaned).length > 0) modelQuotas = cleaned;
  }
  return {
    quotas: isRecord(usage.quotas) ? usage.quotas : null,
    plan: usage.plan ?? null,
    ...(model ? { model } : {}),
    ...(modelQuotas ? { modelQuotas } : {}),
    message: typeof usage.message === "string" ? usage.message : null,
    fetchedAt,
    source,
    bankedResetCredits: Number.isFinite(bankedResetCredits) ? bankedResetCredits : undefined,
    billing: sanitizeProviderBillingStatus(usage.billing),
  };
}

/**
 * Mark a kept previous snapshot as stale so the marker survives page reloads and refresh-all
 * (#68). `_staleSince` keeps the age of the data actually shown. Returns `previous` itself when
 * it already carries the same marker, so callers can skip a redundant write.
 */
export function markProviderLimitsCacheEntryStale(
  previous: ProviderLimitsCacheEntry,
  reason: string | null | undefined
): ProviderLimitsCacheEntry {
  const staleReason = reason ?? null;
  if (previous._stale && previous._staleReason === staleReason) return previous;
  return {
    ...previous,
    _stale: true,
    _staleSince: previous._staleSince || previous.fetchedAt,
    _staleReason: staleReason,
  };
}

/** True when `candidate` holds data fetched strictly after `reference` (or `reference` is absent). */
export function isProviderLimitsSnapshotNewer(
  candidate: ProviderLimitsCacheEntry | null | undefined,
  reference: ProviderLimitsCacheEntry | null | undefined
): boolean {
  if (!candidate) return false;
  if (!reference) return true;
  return Date.parse(candidate.fetchedAt) > Date.parse(reference.fetchedAt);
}

/**
 * Resolve the snapshot a failed poll keeps. `baseline` is the row read before the poll started,
 * `latest` the row read after it returned. If an overlapping poll stored a newer snapshot in
 * between, that success outranks this older poll's error: serve it untouched instead of marking
 * it stale (#68). Otherwise `latest` is marked stale.
 */
export function keepProviderLimitsSnapshot(
  latest: ProviderLimitsCacheEntry,
  baseline: ProviderLimitsCacheEntry | null | undefined,
  reason: string | null | undefined
): ProviderLimitsCacheEntry {
  return isProviderLimitsSnapshotNewer(latest, baseline)
    ? latest
    : markProviderLimitsCacheEntryStale(latest, reason);
}

export function mergeProviderLimitsCacheEntry(
  provider: string,
  next: ProviderLimitsCacheEntry,
  previous: ProviderLimitsCacheEntry | null | undefined
): ProviderLimitsCacheEntry {
  if (!previous) return next;

  if (!next.quotas && next.message && hasUsableCachedData(previous)) {
    return previous;
  }

  if (provider !== GROK_CLI_PROVIDER) return next;

  const nextBilling = next.billing;
  const previousBilling = previous.billing;
  if (
    !nextBilling ||
    nextBilling.additionalCreditsUrl !== GROK_BUILD_ADDITIONAL_CREDITS_URL ||
    nextBilling.autoTopUp.available ||
    !previousBilling ||
    previousBilling.additionalCreditsUrl !== GROK_BUILD_ADDITIONAL_CREDITS_URL
  )
    return next;

  return {
    ...next,
    billing: {
      ...nextBilling,
      autoTopUp: previousBilling.autoTopUp,
    },
  };
}
