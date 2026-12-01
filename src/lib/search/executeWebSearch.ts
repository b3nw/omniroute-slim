import { getProviderCredentials } from "@/sse/services/auth";
import { getApiKeyById } from "@/lib/db/apiKeys";
import { getSettings } from "@/lib/db/settings";
import { constrainConnectionsToQuota, resolveQuotaKeyScope } from "@/lib/quota/quotaKey";
import { isProviderBlockedByIdOrAlias } from "@/shared/utils/noAuthProviders";
import { isAllRateLimitedCredentials } from "@/app/api/v1/_shared/rateLimit";
import {
  orderAutoSearchFallbacks,
  selectUnbackedOffSearchCredentials,
} from "@/lib/search/codexSearchAutoFallback";
import { recordCost } from "@/domain/costRules";
import * as defaultLog from "@/sse/utils/logger";
import {
  getAllSearchProviders,
  getSearchProvider,
  isUnconfiguredLoopbackSearchProvider,
  resolveSearchProvider,
  selectProvider,
  supportsSearchType,
  getSearchCredentialFallbacks,
  SEARCH_PROVIDERS,
  type SearchProviderConfig,
} from "@omniroute/open-sse/config/searchRegistry.ts";
import { handleSearch, type SearchResponse } from "@omniroute/open-sse/handlers/search.ts";
import {
  computeCacheKey,
  getOrCoalesce,
  SEARCH_CACHE_DEFAULT_TTL_MS,
} from "@omniroute/open-sse/services/searchCache.ts";

type SearchLogger = typeof defaultLog;

export interface ExecuteWebSearchInput {
  query: string;
  provider?: string;
  max_results?: number;
  limit?: number;
  search_type?: "web" | "news" | "x";
  offset?: number;
  country?: string;
  language?: string;
  time_range?: "any" | "day" | "week" | "month" | "year";
  content?: {
    snippet?: boolean;
    full_page?: boolean;
    format?: "text" | "markdown";
    max_characters?: number;
  };
  filters?: {
    include_domains?: string[];
    exclude_domains?: string[];
    safe_search?: "off" | "moderate" | "strict";
  };
  provider_options?: Record<string, unknown>;
  strict_filters?: boolean;
  apiKeyId?: string | null;
  allowedConnections?: string[] | null;
  allowedQuotas?: string[] | null;
  log?: SearchLogger;
}

export interface ExecuteWebSearchResult {
  cached: boolean;
  data: SearchResponse;
}

export class WebSearchExecutionError extends Error {
  statusCode: number;

  constructor(message: string, statusCode: number) {
    super(message);
    this.statusCode = statusCode;
  }
}

async function resolveAllowedConnectionsForSearch(
  input: Pick<ExecuteWebSearchInput, "allowedConnections" | "allowedQuotas" | "apiKeyId">
): Promise<string[] | null> {
  if (Array.isArray(input.allowedConnections) && input.allowedConnections.length === 0) {
    return [];
  }

  let allowedConnections = input.allowedConnections;
  let allowedQuotas = input.allowedQuotas;

  if (
    (allowedConnections === undefined || allowedQuotas === undefined) &&
    input.apiKeyId &&
    input.apiKeyId !== "local"
  ) {
    let keyRow: Awaited<ReturnType<typeof getApiKeyById>>;
    try {
      keyRow = await getApiKeyById(input.apiKeyId);
    } catch {
      throw new WebSearchExecutionError("API key policy unavailable", 503);
    }
    if (allowedConnections === undefined) {
      allowedConnections =
        Array.isArray(keyRow?.allowedConnections) && keyRow.allowedConnections.length > 0
          ? keyRow.allowedConnections
          : null;
    }
    if (allowedQuotas === undefined) {
      allowedQuotas =
        Array.isArray(keyRow?.allowedQuotas) && keyRow.allowedQuotas.length > 0
          ? keyRow.allowedQuotas
          : null;
    }
  }

  let effective: string[] | null = null;
  if (Array.isArray(allowedConnections)) {
    const cleaned = allowedConnections
      .filter((id): id is string => typeof id === "string" && id.trim().length > 0)
      .map((id) => id.trim());
    if (cleaned.length === 0) {
      return [];
    }
    effective = cleaned;
  }

  if (Array.isArray(allowedQuotas) && allowedQuotas.length > 0) {
    const cleanedQuotas = allowedQuotas
      .filter((id): id is string => typeof id === "string" && id.trim().length > 0)
      .map((id) => id.trim());
    if (cleanedQuotas.length === 0) {
      return [];
    }
    let quotaScope: Awaited<ReturnType<typeof resolveQuotaKeyScope>>;
    try {
      quotaScope = await resolveQuotaKeyScope(cleanedQuotas);
    } catch {
      throw new WebSearchExecutionError("API key policy unavailable", 503);
    }
    if (quotaScope.connectionIds.length === 0) {
      return [];
    }
    effective = constrainConnectionsToQuota(effective ?? [], quotaScope.connectionIds);
  }

  return effective;
}

async function resolveSearchCredentials(
  providerId: string,
  allowedConnections: string[] | null = null,
  blockedProviders: unknown = []
) {
  if (isProviderBlockedByIdOrAlias(providerId, blockedProviders)) {
    return null;
  }
  if (Array.isArray(allowedConnections) && allowedConnections.length === 0) {
    return null;
  }
  const normalizedAllowed =
    allowedConnections && allowedConnections.length > 0 ? allowedConnections : null;
  const creds = await selectUnbackedOffSearchCredentials(
    providerId,
    (excludeConnectionIds) =>
      getProviderCredentials(
        providerId,
        null,
        normalizedAllowed,
        null,
        excludeConnectionIds.length > 0 ? { excludeConnectionIds } : {}
      ).catch(() => null),
    isAllRateLimitedCredentials
  );
  if (creds && !isAllRateLimitedCredentials(creds)) return creds;
  for (const fallbackId of getSearchCredentialFallbacks(providerId)) {
    if (isProviderBlockedByIdOrAlias(fallbackId, blockedProviders)) continue;
    const fallback = await selectUnbackedOffSearchCredentials(
      providerId,
      (excludeConnectionIds) =>
        getProviderCredentials(
          fallbackId,
          null,
          normalizedAllowed,
          null,
          excludeConnectionIds.length > 0 ? { excludeConnectionIds } : {}
        ).catch(() => null),
      isAllRateLimitedCredentials
    );
    if (fallback && !isAllRateLimitedCredentials(fallback)) return fallback;
  }
  return null;
}

function buildDomainFilter(filters?: {
  include_domains?: string[];
  exclude_domains?: string[];
}): string[] | undefined {
  if (!filters) return undefined;
  const parts: string[] = [];
  if (filters.include_domains?.length) parts.push(...filters.include_domains);
  if (filters.exclude_domains?.length) parts.push(...filters.exclude_domains.map((d) => `-${d}`));
  return parts.length > 0 ? parts : undefined;
}

function normalizeMaxResults(input: ExecuteWebSearchInput, providerConfig: SearchProviderConfig) {
  const fromMaxResults =
    typeof input.max_results === "number"
      ? input.max_results
      : typeof input.max_results === "string"
        ? Number(input.max_results)
        : Number.NaN;
  const fromLimit =
    typeof input.limit === "number"
      ? input.limit
      : typeof input.limit === "string"
        ? Number(input.limit)
        : Number.NaN;
  const requested = Number.isFinite(fromMaxResults)
    ? fromMaxResults
    : Number.isFinite(fromLimit)
      ? fromLimit
      : providerConfig.defaultMaxResults;
  return Math.min(Math.max(1, requested), providerConfig.maxMaxResults);
}

function assertValidSearchInput(input: ExecuteWebSearchInput) {
  if (typeof input.query !== "string" || input.query.trim().length === 0) {
    throw new WebSearchExecutionError("Missing required field: query", 400);
  }
  if (input.query.trim().length > 500) {
    throw new WebSearchExecutionError("Query must be 500 characters or fewer", 400);
  }
  if (
    input.search_type &&
    input.search_type !== "web" &&
    input.search_type !== "news" &&
    input.search_type !== "x"
  ) {
    throw new WebSearchExecutionError(`Unsupported search_type: ${String(input.search_type)}`, 400);
  }
}

export async function executeWebSearch(
  input: ExecuteWebSearchInput
): Promise<ExecuteWebSearchResult> {
  assertValidSearchInput(input);

  const log = input.log || defaultLog;
  if (input.provider === "x_search") input.provider = "x-search";
  if (input.provider === "xquik" || input.provider === "xquik_search") {
    input.provider = "xquik-search";
  }
  if (input.provider === "anysearch" || input.provider === "anysearch_search") {
    input.provider = "anysearch-search";
  }
  if (input.provider === "x-search" || input.provider === "xquik-search") input.search_type = "x";
  const searchType = input.search_type || "web";

  const settings = await getSettings().catch(() => ({}) as any);
  const blockedProviders = settings?.blockedProviders || [];

  if (input.provider) {
    if (isProviderBlockedByIdOrAlias(input.provider, blockedProviders)) {
      throw new WebSearchExecutionError(
        `Search provider ${input.provider} is blocked by security policy`,
        403
      );
    }
    const explicitProvider = resolveSearchProvider(input.provider);
    if (!explicitProvider) {
      throw new WebSearchExecutionError(`Unknown search provider: ${input.provider}`, 400);
    }
    if (isProviderBlockedByIdOrAlias(explicitProvider.id, blockedProviders)) {
      throw new WebSearchExecutionError(
        `Search provider ${explicitProvider.id} is blocked by security policy`,
        403
      );
    }
    if (!supportsSearchType(explicitProvider, searchType)) {
      throw new WebSearchExecutionError(
        `Search provider ${input.provider} does not support search_type: ${searchType}`,
        400
      );
    }
  }

  let providerConfig = selectProvider(input.provider, searchType);
  if (
    providerConfig &&
    !input.provider &&
    isProviderBlockedByIdOrAlias(providerConfig.id, blockedProviders)
  ) {
    const unblockedNonFallback = Object.values(SEARCH_PROVIDERS)
      .filter(
        (provider) =>
          !provider.fallbackOnly &&
          supportsSearchType(provider, searchType) &&
          !isProviderBlockedByIdOrAlias(provider.id, blockedProviders)
      )
      .sort((a, b) => a.costPerQuery - b.costPerQuery)[0];
    const unblockedFallback = unblockedNonFallback
      ? null
      : orderAutoSearchFallbacks(
          Object.values(SEARCH_PROVIDERS).filter(
            (provider) =>
              provider.fallbackOnly &&
              supportsSearchType(provider, searchType) &&
              !isProviderBlockedByIdOrAlias(provider.id, blockedProviders)
          ),
          (a, b) => a.costPerQuery - b.costPerQuery
        )[0] || null;
    providerConfig = unblockedNonFallback || unblockedFallback;
  }
  if (!providerConfig) {
    throw new WebSearchExecutionError(
      input.provider
        ? `Unknown search provider: ${input.provider}`
        : `No search providers available. Add an API key for a search provider (${getAllSearchProviders(
            blockedProviders
          )
            .map((provider) => provider.id)
            .join(", ")}) in the dashboard.`,
      400
    );
  }

  const allowedConnections = await resolveAllowedConnectionsForSearch(input);
  if (Array.isArray(allowedConnections) && allowedConnections.length === 0) {
    throw new WebSearchExecutionError(
      "No eligible connections matched the requested search constraints",
      403
    );
  }

  let credentials: Record<string, any> | null = null;
  let alternateProviderId: string | undefined;
  let alternateCredentials: Record<string, any> | null = null;

  if (input.provider) {
    credentials = await resolveSearchCredentials(
      providerConfig.id,
      allowedConnections,
      blockedProviders
    );
    if (
      !credentials &&
      providerConfig.authType === "none" &&
      typeof input.provider_options?.baseUrl === "string" &&
      input.provider_options.baseUrl.trim().length > 0
    ) {
      credentials = {
        providerSpecificData: { baseUrl: input.provider_options.baseUrl.trim() },
      };
    }
    if (
      !credentials &&
      providerConfig.authType === "none" &&
      !isUnconfiguredLoopbackSearchProvider(providerConfig)
    ) {
      credentials = {};
    }
    if (!credentials) {
      throw new WebSearchExecutionError(
        providerConfig.authType === "none"
          ? `Search provider ${providerConfig.id} is not configured. Set its base URL in the dashboard or pass provider_options.baseUrl.`
          : `No credentials configured for search provider: ${providerConfig.id}. Add an API key for "${providerConfig.id}" in the dashboard.`,
        400
      );
    }
  } else {
    // Auto-select: prefer the cheapest non-fallback provider that actually has
    // credentials. Fallback-only free providers are a last resort, so a
    // configured paid provider is never skipped just because a cheaper
    // no-credentials provider appears first in the cost sort (issue #11524).
    const candidateProviders = Object.values(SEARCH_PROVIDERS)
      .filter(
        (provider) =>
          !provider.fallbackOnly &&
          supportsSearchType(provider, searchType) &&
          !isProviderBlockedByIdOrAlias(provider.id, blockedProviders)
      )
      .sort((a, b) => a.costPerQuery - b.costPerQuery);

    for (const candidate of candidateProviders) {
      const candidateCredentials = await resolveSearchCredentials(
        candidate.id,
        allowedConnections,
        blockedProviders
      );
      if (candidateCredentials) {
        providerConfig = candidate;
        credentials = candidateCredentials;
        break;
      }
    }

    if (!credentials) {
      // Last resort: fallback-only providers so out-of-the-box search
      // still works when no credentialed provider is configured.
      // Codex's subscription fallback is only included when opted in (#17933).
      const fallbackProviders = orderAutoSearchFallbacks(
        Object.values(SEARCH_PROVIDERS).filter(
          (provider) =>
            provider.fallbackOnly &&
            supportsSearchType(provider, searchType) &&
            !isProviderBlockedByIdOrAlias(provider.id, blockedProviders)
        ),
        (a, b) => a.costPerQuery - b.costPerQuery
      );

      for (const fallbackProvider of fallbackProviders) {
        if (fallbackProvider.id === "duckduckgo-free") {
          providerConfig = fallbackProvider;
          credentials = {};
          break;
        }
        const fallbackCredentials = await resolveSearchCredentials(
          fallbackProvider.id,
          allowedConnections,
          blockedProviders
        );
        if (fallbackCredentials) {
          providerConfig = fallbackProvider;
          credentials = fallbackCredentials;
          break;
        }
      }
    }

    if (!credentials) {
      throw new WebSearchExecutionError(
        `No credentials configured for any search provider. Add an API key for a search provider (${Object.keys(
          SEARCH_PROVIDERS
        ).join(", ")}) in the dashboard.`,
        400
      );
    }

    // Exclude fallback-only providers from execution-time alternates.
    // They are reserved for last-resort primary selection.
    const otherIds = Object.values(SEARCH_PROVIDERS)
      .filter(
        (provider) =>
          !provider.fallbackOnly &&
          supportsSearchType(provider, searchType) &&
          !isProviderBlockedByIdOrAlias(provider.id, blockedProviders)
      )
      .sort((a, b) => a.costPerQuery - b.costPerQuery)
      .map((provider) => provider.id)
      .filter((providerId) => providerId !== providerConfig!.id);

    for (const providerId of otherIds) {
      const altConfig = getSearchProvider(providerId);
      const altCreds = await resolveSearchCredentials(
        providerId,
        allowedConnections,
        blockedProviders
      );
      if (altConfig && altCreds) {
        alternateProviderId = providerId;
        alternateCredentials = altCreds;
        break;
      }
    }
  }

  const clampedMaxResults = normalizeMaxResults(input, providerConfig);
  const cacheKey = computeCacheKey(
    input.query.trim(),
    providerConfig.id,
    searchType,
    clampedMaxResults,
    input.country,
    input.language,
    {
      filters: input.filters,
      offset: input.offset,
      time_range: input.time_range,
      content: input.content,
      strict_filters: input.strict_filters,
      provider_options: input.provider_options,
    },
    {
      allowedConnections,
      connectionId: credentials?.connectionId ?? null,
      alternateProvider: alternateProviderId ?? null,
      alternateConnectionId: alternateCredentials?.connectionId ?? null,
    }
  );
  const ttl = providerConfig.cacheTTLMs ?? SEARCH_CACHE_DEFAULT_TTL_MS;

  const { data, cached } = await getOrCoalesce(cacheKey, ttl, async () => {
    const result = await handleSearch({
      query: input.query.trim(),
      provider: providerConfig.id,
      maxResults: clampedMaxResults,
      searchType,
      country: input.country,
      language: input.language,
      timeRange: input.time_range,
      offset: input.offset,
      domainFilter: buildDomainFilter(input.filters),
      contentOptions: input.content,
      strictFilters: input.strict_filters,
      providerOptions: input.provider_options,
      credentials,
      alternateProvider: alternateProviderId,
      alternateCredentials,
      log,
      connectionId: credentials?.connectionId || undefined,
      apiKeyId: input.apiKeyId || undefined,
    });

    if (!result.success || !result.data) {
      throw new WebSearchExecutionError(result.error || "Search failed", result.status || 502);
    }

    return result.data;
  });

  if (!cached && input.apiKeyId && input.apiKeyId !== "local" && data.usage?.search_cost_usd > 0) {
    try {
      recordCost(input.apiKeyId, data.usage.search_cost_usd);
    } catch (error: any) {
      log.warn("SEARCH", `Cost recording failed: ${error?.message || String(error)}`);
    }
  }

  return { data, cached };
}
