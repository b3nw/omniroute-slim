/**
 * inferxConnection.ts — pure detection of InferX connections for the
 * informational credit-balance monitor (Usage → Provider Limits).
 *
 * InferX can be connected two ways:
 *  - the first-class `inferx` provider, or
 *  - an OpenAI-compatible node (`openai-compatible-<type>-<uuid>`) whose base URL
 *    points at an `inferx.net` host — the shape most existing installs use.
 *
 * Detection never decides where a credential is sent: the billing fetcher
 * (open-sse/services/usage/inferx.ts) always talks to the fixed trusted host
 * regardless of the connection's base URL. Kept dependency-free so the client
 * dashboard, the server provider-limits layer and open-sse can all import it.
 */

export const INFERX_PROVIDER_ID = "inferx";
/** The only host the InferX session cookie is ever sent to. */
export const INFERX_TRUSTED_HOST = "model.inferx.net";
/** Marker stamped on InferX quota entries so the dashboard parser can recognize
 * them even when the connection's provider id is a dynamic compatible-node id. */
export const INFERX_QUOTA_SOURCE = "inferxBillingSummary";

const OPENAI_COMPATIBLE_PREFIX = "openai-compatible-";

type InferxConnectionLike = {
  provider?: unknown;
  providerSpecificData?: unknown;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** True when `baseUrl` is an http(s) URL on `inferx.net` or one of its subdomains. */
export function isInferxBaseUrl(baseUrl: unknown): boolean {
  if (typeof baseUrl !== "string" || !baseUrl.trim()) return false;
  try {
    const url = new URL(baseUrl.trim());
    if (url.protocol !== "https:" && url.protocol !== "http:") return false;
    const host = url.hostname.toLowerCase();
    return host === "inferx.net" || host.endsWith(".inferx.net");
  } catch {
    return false;
  }
}

/** True for providers whose connection form should offer the InferX credit fields. */
export function isInferxProviderTarget(provider: unknown, baseUrl?: unknown): boolean {
  if (provider === INFERX_PROVIDER_ID) return true;
  return (
    typeof provider === "string" &&
    provider.startsWith(OPENAI_COMPATIBLE_PREFIX) &&
    isInferxBaseUrl(baseUrl)
  );
}

/**
 * True when the connection should be monitored by the InferX credit fetcher:
 * the first-class provider, or a compatible node pointed at InferX (or one the
 * operator explicitly configured with an InferX tenant ID).
 */
export function isInferxUsageConnection(
  connection: InferxConnectionLike | null | undefined
): boolean {
  if (!connection) return false;
  const { provider } = connection;
  if (provider === INFERX_PROVIDER_ID) return true;
  if (typeof provider !== "string" || !provider.startsWith(OPENAI_COMPATIBLE_PREFIX)) {
    return false;
  }
  const data = isRecord(connection.providerSpecificData) ? connection.providerSpecificData : {};
  if (isInferxBaseUrl(data.baseUrl)) return true;
  return typeof data.inferxTenantId === "string" && data.inferxTenantId.trim().length > 0;
}

/**
 * True when a usage payload is an InferX credit-balance result (see
 * buildInferxUsageResult). Routing-side consumers use this to keep the
 * informational balance out of saturation / headroom signals.
 */
export function isInferxCreditUsageResult(result: unknown): boolean {
  if (!isRecord(result)) return false;
  if (result.plan === "InferX" || result.plan === "InferX (Quota Exceeded)") return true;
  const quotas = result.quotas;
  if (!isRecord(quotas)) return false;
  return Object.values(quotas).some(
    (quota) => isRecord(quota) && quota.quotaSource === INFERX_QUOTA_SOURCE
  );
}
