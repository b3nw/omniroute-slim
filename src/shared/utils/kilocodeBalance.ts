/**
 * kilocodeBalance.ts — constants + pure helpers for the informational Kilo Code
 * credit-balance monitor (Usage → Provider Limits).
 *
 * Kilo Code is a first-class `kilocode` OAuth provider (unlike InferX, it has no
 * `openai-compatible-*` compatible-node shape), so recognition is a plain id
 * check — there is no dynamic-node remapping here. Kept dependency-free so the
 * client dashboard, the server provider-limits layer and open-sse can all import it.
 */

export const KILOCODE_PROVIDER_ID = "kilocode";
/** The only host the Kilo Code OAuth bearer is ever sent to for balance reads. */
export const KILOCODE_TRUSTED_HOST = "api.kilo.ai";
/** Marker stamped on the Kilo Code quota entry so the dashboard parser can
 * recognize it without relying on the provider id alone. */
export const KILOCODE_QUOTA_SOURCE = "kilocodeProfileBalance";

type KilocodeConnectionLike = {
  provider?: unknown;
};

/** True for the first-class `kilocode` provider (its `kc` alias resolves to this id upstream). */
export function isKilocodeUsageConnection(
  connection: KilocodeConnectionLike | null | undefined
): boolean {
  return !!connection && connection.provider === KILOCODE_PROVIDER_ID;
}

/**
 * True when a usage payload is a Kilo Code credit-balance result (see
 * buildKilocodeUsageResult). Routing-side consumers use this to keep the
 * informational balance out of saturation / headroom signals.
 */
export function isKilocodeCreditUsageResult(result: unknown): boolean {
  if (!result || typeof result !== "object" || Array.isArray(result)) return false;
  const record = result as Record<string, unknown>;
  if (record.plan === "Kilo Code" || record.plan === "Kilo Code (Depleted)") return true;
  const quotas = record.quotas;
  if (!quotas || typeof quotas !== "object" || Array.isArray(quotas)) return false;
  return Object.values(quotas as Record<string, unknown>).some(
    (quota) =>
      !!quota &&
      typeof quota === "object" &&
      (quota as Record<string, unknown>).quotaSource === KILOCODE_QUOTA_SOURCE
  );
}
