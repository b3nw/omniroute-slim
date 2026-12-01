import { USAGE_SUPPORTED_PROVIDERS } from "@/shared/constants/providers";
import { INFERX_PROVIDER_ID, isInferxUsageConnection } from "@/shared/utils/inferxConnection";

export interface ProviderQuotaVisibilityConnection {
  quotaVisible?: boolean;
}

export interface ProviderQuotaConnection {
  provider?: unknown;
  authType?: unknown;
  providerSpecificData?: unknown;
}

export function isProviderQuotaVisible(connection: ProviderQuotaVisibilityConnection): boolean {
  return connection.quotaVisible !== false;
}

/**
 * True when `providerId` exposes provider quota. Pass the `connection` for
 * compatible-node providers: an `openai-compatible-*` node pointed at InferX
 * carries a dynamic id that no static list can name, so it is only recognized
 * from the connection's own data.
 */
export function supportsProviderQuota(
  providerId: string,
  connection?: ProviderQuotaConnection | null
): boolean {
  if (USAGE_SUPPORTED_PROVIDERS.includes(providerId)) return true;
  if (!connection) return false;
  return isInferxUsageConnection({ ...connection, provider: connection.provider ?? providerId });
}

/**
 * True when a connection belongs on the quota dashboards (Usage → Provider
 * Limits, home Provider Quota widget). Mirrors the server-side
 * `isSupportedUsageConnection` auth-type rules: InferX (first-class or a
 * compatible node pointed at InferX) is API-key only; every other provider must
 * be a static usage-supported id with an OAuth or API-key connection.
 */
export function isQuotaDashboardConnection(
  connection: ProviderQuotaConnection | null | undefined
): boolean {
  if (!connection) return false;
  if (isInferxUsageConnection(connection)) {
    return connection.authType === "apikey" || connection.authType === "api_key";
  }
  return (
    typeof connection.provider === "string" &&
    USAGE_SUPPORTED_PROVIDERS.includes(connection.provider) &&
    (connection.authType === "oauth" || connection.authType === "apikey")
  );
}

/**
 * Provider key used to group, label, order and filter quota cards. InferX
 * compatible nodes collapse under the first-class `inferx` key so they render
 * as "InferX" instead of an opaque `openai-compatible-*` id.
 */
export function getQuotaProviderKey(connection: ProviderQuotaConnection): string {
  if (isInferxUsageConnection(connection)) return INFERX_PROVIDER_ID;
  return typeof connection.provider === "string" ? connection.provider : "";
}
