/**
 * Shared admission and accounting for the decision routes (/v1/systemone, /v1/decisions; #39).
 *
 * - Admission: route auth and the body-independent key policy run before the body is read;
 *   the body is then read under a byte cap and a raw-byte structure check, so neither a
 *   refused key nor a compact expansion bomb gets a large body buffered or parsed.
 * - Connection scope: the API key's `allowedConnections`, narrowed by its quota pools
 *   (`allowedQuotas`, same rule as chat) and by an explicit `x-omniroute-connection` pin.
 *   An empty result FAILS CLOSED here: credential selection treats `[]` as "unrestricted".
 * - Credential sentinels: no credential, `allRateLimited` (429) and `allExpired` (401) are
 *   answered before any upstream call.
 * - Usage: usage_history (`endpoint` dimension), spend (`recordCost`) and token limits, the
 *   same ledgers chat and embeddings write. Token limits are checked up front on the same
 *   provider/model dimensions the recorder charges.
 */
import { errorResponse } from "@omniroute/open-sse/utils/error.ts";
import { HTTP_STATUS } from "@omniroute/open-sse/config/constants.ts";
import { recordTokenUsage } from "@omniroute/open-sse/services/tokenLimitCounter.ts";
import type { DecisionUsageRecorder } from "@omniroute/open-sse/handlers/decisionUsage.ts";
import {
  DECISION_JSON_STRUCTURE_LIMITS,
  readBoundedJsonWithSize,
} from "@omniroute/open-sse/services/decision/transport.ts";
import { recordCost } from "@/domain/costRules";
import { constrainConnectionsToQuota, resolveQuotaKeyScope } from "@/lib/quota/quotaKey";
import { calculateCost, saveRequestUsage } from "@/lib/usageDb";
import {
  checkApiKeyTokenLimit,
  enforceApiKeyPreBodyPolicy,
  type ApiKeyMetadata,
} from "@/shared/utils/apiKeyPolicy";
import { enforceClientApiRouteAuth } from "@/shared/utils/clientApiRouteAuth";
import {
  isAllRateLimitedCredentials,
  rateLimitedProviderResponse,
} from "@/app/api/v1/_shared/rateLimit";

export type DecisionConnectionScope = {
  allowedConnections: string[] | null;
  rejection: Response | null;
};

export const DECISION_CONNECTION_PIN_HEADER = "x-omniroute-connection";

/**
 * Every decision route serves the "decisions" endpoint category, whatever URL alias reached
 * it, and calls its model directly (never a combo): a combo or combo-mapping rule matching
 * the id must not exempt it from the key's model rules.
 */
export const DECISION_ENDPOINT_POLICY = { expectedEndpointCategory: "decisions" } as const;
export const DECISION_MODEL_POLICY = { ...DECISION_ENDPOINT_POLICY, directModelTarget: true };

const PAYLOAD_TOO_LARGE = 413;

/**
 * Route auth plus the body-independent key policy (status, schedule, endpoint category,
 * budget), before a single body byte is buffered. The full policy, run once the model is
 * known, is the only one that charges the key's rate-limit windows.
 */
export async function admitDecisionRequest(request: Request): Promise<Response | null> {
  const rejection =
    (await enforceClientApiRouteAuth(request)) ??
    (await enforceApiKeyPreBodyPolicy(request, DECISION_ENDPOINT_POLICY)).rejection;
  if (rejection) await request.body?.cancel().catch(() => {});
  return rejection;
}

export function decisionBodyTooLarge(limit: number): Response {
  return errorResponse(PAYLOAD_TOO_LARGE, `Decisions request body exceeds ${limit} bytes`);
}

/**
 * Bounded JSON body of a decision route: a declared or streamed body over `limit` is a 413
 * before the rest is buffered; raw bytes over the structure limits (nesting, containers,
 * members, property-name bytes, non-media bytes) are a 400 before `JSON.parse` can expand them.
 */
export async function readDecisionJson(
  request: Request,
  limit: number
): Promise<{ body: unknown; bytes: number } | Response> {
  if (Number(request.headers.get("content-length")) > limit) {
    await request.body?.cancel().catch(() => {});
    return decisionBodyTooLarge(limit);
  }
  try {
    return await readBoundedJsonWithSize(request, limit, DECISION_JSON_STRUCTURE_LIMITS);
  } catch (error) {
    const reason = error instanceof Error ? error.message : "";
    if (reason === "oversized") return decisionBodyTooLarge(limit);
    const message =
      reason === "structural_limit" ? "Invalid or overly complex JSON body" : "Invalid JSON body";
    return errorResponse(HTTP_STATUS.BAD_REQUEST, message);
  }
}

export function decisionCorsOptionsResponse(): Response {
  return new Response(null, {
    headers: {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "*",
    },
  });
}

function scopeRejection(message: string): DecisionConnectionScope {
  return {
    allowedConnections: [],
    rejection: errorResponse(HTTP_STATUS.FORBIDDEN, message),
  };
}

async function keyAllowlist(apiKeyInfo: ApiKeyMetadata | null): Promise<string[] | null> {
  // The DB stores an unrestricted key as []; only a non-empty list restricts.
  const allowed = apiKeyInfo?.allowedConnections?.length ? apiKeyInfo.allowedConnections : null;
  if (!apiKeyInfo?.allowedQuotas?.length) return allowed;
  const quotaScope = await resolveQuotaKeyScope(apiKeyInfo.allowedQuotas);
  return constrainConnectionsToQuota(allowed ?? [], quotaScope.connectionIds);
}

/**
 * The key's connection scope for the decision catalogs; `null` = unrestricted. Unlike the POST
 * routes an empty scope is not refused: the catalog simply lists nothing.
 */
export async function resolveDecisionCatalogScope(
  apiKeyInfo: ApiKeyMetadata | null
): Promise<DecisionConnectionScope> {
  try {
    return { allowedConnections: await keyAllowlist(apiKeyInfo), rejection: null };
  } catch {
    return {
      allowedConnections: [],
      rejection: errorResponse(HTTP_STATUS.SERVICE_UNAVAILABLE, "API key quota scope unavailable"),
    };
  }
}

/** The connection ids a decision may be served by; `null` = unrestricted. */
export async function resolveDecisionConnectionScope(
  apiKeyInfo: ApiKeyMetadata | null,
  pinnedConnectionId?: string | null
): Promise<DecisionConnectionScope> {
  const keyScope = await resolveDecisionCatalogScope(apiKeyInfo);
  if (keyScope.rejection) return keyScope;
  let allowed = keyScope.allowedConnections;
  const pin = pinnedConnectionId?.trim();
  if (pin) {
    if (allowed && !allowed.includes(pin)) {
      return scopeRejection("Connection outside this API key's permitted scope");
    }
    allowed = [pin];
  }
  if (Array.isArray(allowed) && allowed.length === 0) {
    return scopeRejection("No connection in this API key's scope can serve decisions");
  }
  return { allowedConnections: allowed, rejection: null };
}

type CredentialSentinel = {
  allExpired?: boolean;
  expiredCount?: number;
};

/** Refuses the selector's sentinels; null when `credentials` is a usable record. */
export function decisionCredentialRejection(
  provider: string,
  credentials: unknown
): Response | null {
  if (!credentials) {
    return errorResponse(
      HTTP_STATUS.BAD_REQUEST,
      `No active credentials for provider: ${provider}`
    );
  }
  if (isAllRateLimitedCredentials(credentials)) {
    return rateLimitedProviderResponse(provider, credentials);
  }
  const sentinel = credentials as CredentialSentinel;
  if (sentinel.allExpired === true) {
    return errorResponse(
      HTTP_STATUS.UNAUTHORIZED,
      `[${provider}] All ${sentinel.expiredCount || 1} connection(s) authentication expired — please reconnect in the dashboard`
    );
  }
  return null;
}

export type DecisionUsageTarget = {
  /** Provider and model used for pricing and the usage_history row. */
  provider: string;
  model: string;
  endpoint: "/v1/systemone" | "/v1/decisions";
  apiKeyInfo: ApiKeyMetadata | null;
};

/**
 * 429 when the key's token limit on the target's provider or model is spent. The key policy
 * only sees the model, so this re-checks on the exact dimensions the recorder charges; pass
 * the same `target` to `createDecisionUsageRecorder`.
 */
export function decisionTokenLimitRejection(target: DecisionUsageTarget): Response | null {
  const apiKeyId = target.apiKeyInfo?.id;
  if (!apiKeyId) return null;
  return checkApiKeyTokenLimit(apiKeyId, target.provider, target.model);
}

async function decisionCostUsd(
  target: DecisionUsageTarget,
  tokens: { input: number; output: number },
  reportedCostUsd: number | null
): Promise<number> {
  if (reportedCostUsd !== null) return reportedCostUsd;
  const cost = await calculateCost(target.provider, target.model, tokens);
  return Number.isFinite(cost) && cost > 0 ? cost : 0;
}

/** Usage/spend/token-limit recorder for one successful decision (see the module comment). */
export function createDecisionUsageRecorder(target: DecisionUsageTarget): DecisionUsageRecorder {
  return async (usage) => {
    const tokens = { input: usage.inputTokens, output: usage.outputTokens };
    const costUsd = await decisionCostUsd(target, tokens, usage.reportedCostUsd);
    const apiKeyId = target.apiKeyInfo?.id ?? null;
    void saveRequestUsage({
      provider: target.provider,
      model: target.model,
      tokens,
      status: "200",
      success: true,
      latencyMs: usage.latencyMs,
      connectionId: usage.connectionId,
      apiKeyId,
      apiKeyName: target.apiKeyInfo?.name ?? null,
      endpoint: target.endpoint,
    }).catch(() => {});
    if (apiKeyId) {
      if (costUsd > 0) recordCost(apiKeyId, costUsd);
      recordTokenUsage(apiKeyId, target.provider, target.model, tokens.input + tokens.output);
    }
    return costUsd;
  };
}
