const WEEKLY_MIN_WINDOW_SECONDS = 6 * 24 * 3600;
const SESSION_MAX_WINDOW_SECONDS = 6 * 3600;

export interface QuotaRefreshState {
  status: "loading" | "fresh" | "partial" | "stale" | "error";
  missingWindows?: Array<"session" | "weekly">;
  connectionsRefreshFailed?: boolean;
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function finiteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function validWindow(window: Record<string, unknown>): boolean {
  // The server's projection reports windows seen on inference responses as a percentage only.
  if (window.isPercentageOnly === true) return finiteNumber(window.remainingPercentage);
  return (
    finiteNumber(window.used) && window.used >= 0 && finiteNumber(window.total) && window.total > 0
  );
}

/**
 * Codex `quotas.session` / `quotas.weekly` keys are positional (`primary_window` /
 * `secondary_window`). Classify each valid window by its real duration or `displayName`,
 * falling back to the object key only when neither specifies a bucket.
 */
function classifyCodexWindowBucket(
  window: Record<string, unknown>,
  fallbackKey: "session" | "weekly"
): "session" | "weekly" {
  if (finiteNumber(window.windowSeconds) && window.windowSeconds > 0) {
    if (window.windowSeconds >= WEEKLY_MIN_WINDOW_SECONDS) return "weekly";
    if (window.windowSeconds <= SESSION_MAX_WINDOW_SECONDS) return "session";
  }
  if (typeof window.displayName === "string") {
    const label = window.displayName.trim().toLowerCase();
    if (label === "weekly") return "weekly";
    if (label === "session") return "session";
  }
  return fallbackKey;
}

/**
 * Classifies a live read's outcome, never a decision to release a backend cooldown. The state
 * carries no upstream text, and the payload itself is not displayed: panels read the canonical
 * server projection, which already keeps a stale entry's original age.
 */
export function classifyQuotaObservation(value: unknown, providerId?: string): QuotaRefreshState {
  const usage = record(value);
  if (!usage) return { status: "error" };
  if (providerId !== "codex") return { status: "fresh" };
  if (usage._stale === true) return { status: "stale" };
  if (usage.error || usage.message) return { status: "error" };
  const quotas = record(usage.quotas) ?? {};
  const observed = new Set<"session" | "weekly">();
  for (const key of ["session", "weekly"] as const) {
    const window = record(quotas[key]);
    if (window && validWindow(window)) {
      observed.add(classifyCodexWindowBucket(window, key));
    }
  }
  const missingWindows = (["session", "weekly"] as const).filter((name) => !observed.has(name));
  if (missingWindows.length === 2) return { status: "error" };
  return missingWindows.length ? { status: "partial", missingWindows } : { status: "fresh" };
}
