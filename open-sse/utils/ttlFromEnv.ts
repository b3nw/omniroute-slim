/**
 * Resolve a TTL (in milliseconds) from a minutes-valued environment variable.
 *
 * Only a whole positive integer (after trimming) is accepted. Unset / blank /
 * non-numeric / suffixed ("45s") / scientific ("1e2") / decimal ("0.5") /
 * non-positive values, and values whose millisecond conversion would exceed
 * Number.MAX_SAFE_INTEGER, fall back to `defaultMinutes`, so a typo'd env var
 * can never silently disable the TTL, overflow it to Infinity or turn it negative.
 */
export function resolveTtlMsFromEnv(envVarName: string, defaultMinutes: number): number {
  const fallback = defaultMinutes * 60 * 1000;
  const raw = process.env[envVarName]?.trim();
  if (!raw || !/^\d+$/.test(raw)) return fallback;
  const parsed = Number(raw);
  const ms = parsed * 60 * 1000;
  return parsed > 0 && Number.isFinite(ms) && ms <= Number.MAX_SAFE_INTEGER ? ms : fallback;
}
