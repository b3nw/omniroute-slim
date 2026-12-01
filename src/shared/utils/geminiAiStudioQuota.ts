/**
 * geminiAiStudioQuota.ts — constants + pure helpers for the informational
 * Google AI Studio self-tracked RPM/TPM/RPD usage card (Usage → Provider Limits).
 *
 * Kept dependency-free so the client dashboard, the server provider-limits layer,
 * `informationalQuotaSources.ts` and `open-sse` can all import it without an ESM cycle.
 */

export const GEMINI_AI_STUDIO_PROVIDER_ID = "gemini";
/** Marker stamped on self-tracked local usage windows so routing boundaries drop them. */
export const GEMINI_AI_STUDIO_QUOTA_SOURCE = "localUsageHistory" as const;
/** Short TTL for rolling 60s / Pacific-day local usage snapshots. */
export const GEMINI_AI_STUDIO_CACHE_TTL_MS = 15_000;

const PACIFIC_TZ = "America/Los_Angeles";
const pacificDateFormatter = new Intl.DateTimeFormat("en-US", {
  timeZone: PACIFIC_TZ,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hourCycle: "h23",
});

type GeminiConnectionLike = {
  provider?: unknown;
};

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function parseTimestampMs(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

/** Format an epoch timestamp as `YYYY-MM-DD` in America/Los_Angeles (DST-aware). */
export function getPacificDateKey(epochMs: number): string {
  const parts = pacificDateFormatter.formatToParts(new Date(epochMs));
  let year = "0000";
  let month = "01";
  let day = "01";
  for (const part of parts) {
    if (part.type === "year") year = part.value;
    else if (part.type === "month") month = part.value;
    else if (part.type === "day") day = part.value;
  }
  return `${year}-${month}-${day}`;
}

function isDifferentPacificDay(aMs: number, bMs: number): boolean {
  return getPacificDateKey(aMs) !== getPacificDateKey(bMs);
}

function extractQuotaWindows(snapshot: JsonRecord): unknown[] {
  const out: unknown[] = [];
  const quotas = snapshot.quotas;
  if (Array.isArray(quotas)) out.push(...quotas);
  else if (isRecord(quotas)) out.push(...Object.values(quotas));

  const raw = isRecord(snapshot.raw) ? snapshot.raw : null;
  if (out.length === 0 && raw) {
    const rawQuotas = raw.quotas;
    if (Array.isArray(rawQuotas)) out.push(...rawQuotas);
    else if (isRecord(rawQuotas)) out.push(...Object.values(rawQuotas));
  }

  const modelQuotas = isRecord(snapshot.modelQuotas)
    ? snapshot.modelQuotas
    : isRecord(raw?.modelQuotas)
      ? raw.modelQuotas
      : null;
  if (modelQuotas) {
    for (const modelSet of Object.values(modelQuotas)) {
      if (isRecord(modelSet)) out.push(...Object.values(modelSet));
    }
  }
  return out;
}

/** True for the first-class Google AI Studio `gemini` provider (case-insensitive). */
export function isGeminiAiStudioUsageConnection(
  connection: GeminiConnectionLike | null | undefined
): boolean {
  return (
    !!connection &&
    typeof connection.provider === "string" &&
    connection.provider.toLowerCase() === GEMINI_AI_STUDIO_PROVIDER_ID
  );
}

/**
 * True when a cached Google AI Studio snapshot (either a raw `ProviderLimitsCacheEntry`
 * or a parsed client `quotaData[id]` entry) is stale or expired and should be refreshed.
 *
 * Triggers a refresh when:
 * - No quota windows are cached.
 * - `fetchedAt` is missing/invalid, older than `GEMINI_AI_STUDIO_CACHE_TTL_MS` (15s),
 *   or from an earlier/different Pacific calendar day (RPD rollover).
 * - Any window is flagged `staleAfterReset` or has a `resetAt` timestamp <= `nowMs`.
 */
export function isGeminiAiStudioSnapshotStale(snapshot: unknown, nowMs = Date.now()): boolean {
  if (!isRecord(snapshot)) return true;

  const windows = extractQuotaWindows(snapshot);
  if (windows.length === 0) return true;

  const raw = isRecord(snapshot.raw) ? snapshot.raw : null;
  const fetchedAtMs = parseTimestampMs(raw?.fetchedAt ?? snapshot.fetchedAt);
  if (fetchedAtMs === null) return true;
  if (nowMs - fetchedAtMs >= GEMINI_AI_STUDIO_CACHE_TTL_MS) return true;
  if (isDifferentPacificDay(fetchedAtMs, nowMs)) return true;

  for (const win of windows) {
    if (!isRecord(win)) continue;
    if (win.staleAfterReset === true) return true;
    const resetMs = parseTimestampMs(win.resetAt);
    if (resetMs !== null && nowMs >= resetMs) return true;
  }

  return false;
}
