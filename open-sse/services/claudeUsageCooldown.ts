/**
 * Per-token cooldown for the Claude OAuth usage endpoint
 * (`https://api.anthropic.com/api/oauth/usage`).
 *
 * Anthropic rate-limits this quota endpoint independently of `/v1/messages`.
 * When polled from multiple connections at once (dashboard auto-refresh + the
 * combo health-scheduler), it spams `429` and that surfaces as noisy provider
 * errors plus increased upstream load. Chat with the same token still works.
 *
 * We track a per-access-token "skip until" timestamp. When we see a `429`
 * (honouring the upstream `retry-after` header when present) or a `403`, we
 * suppress further OAuth-usage polls for that token until the cooldown expires.
 * During the cooldown `getClaudeUsage` makes NO outbound request and returns a
 * message-only payload, so the provider-limits layer serves the previous quota
 * snapshot marked stale (#68).
 *
 * Pure helpers (no fetch, no timers) keep this TDD-friendly.
 *
 * Inspired-by upstream 9router commit `79df34ca`.
 */

export const OAUTH_USAGE_429_COOLDOWN_MS = 180_000; // 3 minutes
/** A 403 (token lacks the usage scope / endpoint unavailable) does not clear quickly. */
export const OAUTH_USAGE_403_COOLDOWN_MS = 600_000; // 10 minutes
/** Bounds applied to an upstream `retry-after` hint. */
export const OAUTH_USAGE_RETRY_AFTER_MIN_MS = 30_000;
export const OAUTH_USAGE_RETRY_AFTER_MAX_MS = 3_600_000;

export type ClaudeOauthUsageCooldownReason = "rate_limited" | "forbidden";

interface CooldownEntry {
  until: number;
  reason: ClaudeOauthUsageCooldownReason;
}

const oauthCooldown = new Map<string, CooldownEntry>();

/**
 * Parse a `retry-after` header (delta-seconds or HTTP-date) into a cooldown in ms,
 * clamped to [OAUTH_USAGE_RETRY_AFTER_MIN_MS, OAUTH_USAGE_RETRY_AFTER_MAX_MS].
 * Returns null when the header is missing, unparseable, or not in the future, so the
 * caller applies OAUTH_USAGE_429_COOLDOWN_MS.
 */
export function parseClaudeUsageRetryAfterMs(
  headerValue: string | null | undefined,
  now: number = Date.now()
): number | null {
  if (typeof headerValue !== "string") return null;
  const value = headerValue.trim();
  if (!value) return null;

  let ms: number;
  if (/^\d+(?:\.\d+)?$/.test(value)) {
    ms = Number(value) * 1000;
  } else {
    const date = Date.parse(value);
    if (Number.isNaN(date)) return null;
    ms = date - now;
  }
  if (!Number.isFinite(ms) || ms <= 0) return null;
  return Math.min(OAUTH_USAGE_RETRY_AFTER_MAX_MS, Math.max(OAUTH_USAGE_RETRY_AFTER_MIN_MS, ms));
}

/** Active cooldown for `accessToken` (with its reason), or null when eligible to poll. */
export function getClaudeOauthUsageCooldown(
  accessToken: string | undefined,
  now: number = Date.now()
): CooldownEntry | null {
  if (!accessToken) return null;
  const entry = oauthCooldown.get(accessToken);
  if (!entry) return null;
  if (entry.until > now) return { ...entry };
  // Lazy GC of expired entries — keeps the Map bounded by active tokens.
  oauthCooldown.delete(accessToken);
  return null;
}

/** Returns true while `accessToken` is still inside a 429/403 cooldown window. */
export function isClaudeOauthUsageCoolingDown(
  accessToken: string | undefined,
  now: number = Date.now()
): boolean {
  return getClaudeOauthUsageCooldown(accessToken, now) !== null;
}

function extendCooldown(
  accessToken: string | undefined,
  until: number,
  reason: ClaudeOauthUsageCooldownReason
): void {
  if (!accessToken || !Number.isFinite(until)) return;
  const existing = oauthCooldown.get(accessToken);
  // Never shorten an active window (e.g. a short retry-after after a long 403 backoff).
  if (existing && existing.until > until) return;
  oauthCooldown.set(accessToken, { until: Math.max(existing?.until ?? 0, until), reason });
}

/** Record a 429 from the OAuth usage endpoint for `accessToken`. */
export function markClaudeOauthUsage429(
  accessToken: string | undefined,
  now: number = Date.now(),
  cooldownMs: number = OAUTH_USAGE_429_COOLDOWN_MS
): void {
  extendCooldown(accessToken, now + cooldownMs, "rate_limited");
}

/** Record a 403 from the OAuth usage endpoint for `accessToken`. */
export function markClaudeOauthUsage403(
  accessToken: string | undefined,
  now: number = Date.now(),
  cooldownMs: number = OAUTH_USAGE_403_COOLDOWN_MS
): void {
  extendCooldown(accessToken, now + cooldownMs, "forbidden");
}

/** Test-only: clear all entries. */
export function _resetClaudeOauthUsageCooldown(): void {
  oauthCooldown.clear();
}
