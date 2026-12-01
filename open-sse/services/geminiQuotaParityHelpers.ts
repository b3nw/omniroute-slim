/**
 * geminiQuotaParityHelpers.ts — request-unit metering helpers for Google AI Studio quota
 * tracking (Issue #53). Dependency-free leaf, so the rate-limit tracker, the SQLite store
 * and handlers share it without import cycles.
 *
 * Google meters `:batchEmbedContents` per item for both RPM and RPD, so one HTTP call
 * carrying N items consumes N request units; non-batched calls consume 1.
 */

/** Coerce a request-unit count to a positive integer (1 for missing / invalid values). */
export function normalizeRequestUnits(units: unknown): number {
  return typeof units === "number" && Number.isFinite(units) && units >= 1 ? Math.floor(units) : 1;
}

/**
 * Whether `units` more request slots exceed `limit`. An empty window always admits the
 * request (an oversize batch is left to upstream rather than blocked forever); otherwise
 * it fits only while `used + units <= limit`.
 */
export function exceedsRequestLimit(used: number, units: unknown, limit: number): boolean {
  return used >= limit || (used > 0 && used + normalizeRequestUnits(units) > limit);
}

/**
 * Timestamp of the last rolling-window unit that must expire before `units` more fit under
 * `limit` — the Retry-After anchor for a blocked batch (expiring only the oldest unit is not
 * enough when the batch overflows by more than one). Undefined for an empty window.
 */
export function findBlockingTimestamp(
  timestamps: ReadonlyArray<number> | undefined,
  units: unknown,
  limit: number
): number | undefined {
  const used = timestamps?.length ?? 0;
  if (!timestamps || used === 0) return undefined;
  const overflow = used + normalizeRequestUnits(units) - limit;
  const mustExpire = Math.min(used, Math.max(1, overflow));
  return [...timestamps].sort((a, b) => a - b)[mustExpire - 1];
}

/** Append `units` copies of `ts` to a rolling-window timestamp list. */
export function pushTimestampUnits(timestamps: number[], ts: number, units: number): void {
  for (let i = 0; i < units; i++) timestamps.push(ts);
}

/** Remove up to `units` copies of `ts` (latest first) from a rolling-window timestamp list. */
export function removeTimestampUnits(timestamps: number[], ts: number, units: number): void {
  for (let i = 0; i < units; i++) {
    const idx = timestamps.lastIndexOf(ts);
    if (idx < 0) return;
    timestamps.splice(idx, 1);
  }
}
