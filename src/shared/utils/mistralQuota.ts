/**
 * mistralQuota.ts — constants + pure helpers for the informational Mistral
 * Vibe / API Studio monthly budget monitor (Usage → Provider Limits).
 *
 * Mistral is a first-class `mistral` API-key provider, so recognition is a plain
 * id check. Kept dependency-free so the client dashboard, the server
 * provider-limits layer, `informationalQuotaSources.ts` and open-sse can all
 * import it without an ESM cycle.
 */

export const MISTRAL_PROVIDER_ID = "mistral";
/** `mistral-vibe` (#57): Vibe-key connections read the same billing budget endpoints. */
export const MISTRAL_VIBE_PROVIDER_ID = "mistral-vibe";
/** Marker stamped on Mistral budget windows so every routing boundary can drop them. */
export const MISTRAL_QUOTA_SOURCE = "mistralBillingBudget" as const;

const MISTRAL_USAGE_PROVIDER_IDS: ReadonlySet<string> = new Set([
  MISTRAL_PROVIDER_ID,
  MISTRAL_VIBE_PROVIDER_ID,
]);

type MistralConnectionLike = {
  provider?: unknown;
};

/** True for the first-class `mistral` and `mistral-vibe` providers (case-insensitive). */
export function isMistralUsageConnection(
  connection: MistralConnectionLike | null | undefined
): boolean {
  return (
    !!connection &&
    typeof connection.provider === "string" &&
    MISTRAL_USAGE_PROVIDER_IDS.has(connection.provider.toLowerCase())
  );
}
