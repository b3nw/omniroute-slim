/**
 * Usage hand-off shared by the decision handlers (/v1/systemone, /v1/decisions; #39).
 *
 * The handlers live in open-sse and stay free of the usage/budget stores: the route passes a
 * recorder that writes usage_history, spend and token-limit counters and answers the USD cost
 * it recorded, which the handler puts in the `X-OmniRoute-Response-Cost` header.
 */

export interface DecisionUsage {
  inputTokens: number;
  outputTokens: number;
  /** Exact cost reported by the upstream (OpenRouter `usage.cost`), when present. */
  reportedCostUsd: number | null;
  connectionId: string | null;
  latencyMs: number;
}

/** Records one successful decision; resolves to the USD cost it recorded (0 when unpriced). */
export type DecisionUsageRecorder = (usage: DecisionUsage) => Promise<number>;

export function toTokenCount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

export function toReportedCost(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

/** Never throws: accounting failures must not hide a successful answer. */
export async function recordDecisionUsageSafely(
  recorder: DecisionUsageRecorder | undefined,
  usage: DecisionUsage
): Promise<number> {
  if (!recorder) return usage.reportedCostUsd ?? 0;
  try {
    return await recorder(usage);
  } catch {
    return usage.reportedCostUsd ?? 0;
  }
}
