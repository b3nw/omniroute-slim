import { getModelCatalogCacheVersion } from "@/lib/db/readCache";
import { isHiddenModelMatch, mergeHiddenModelSets } from "@/shared/utils/hiddenModelMatch";

export const MAX_CATALOG_SNAPSHOT_RETRIES = 2;

export type CatalogSnapshotAction = "ok" | "retry" | "conflict";

/**
 * Detect when a concurrent catalog mutation (e.g. discovery + default-hidden TX)
 * committed mid-build so `/v1/models` can rebuild visibility and inventory from
 * the same catalog generation — or fail closed once retries are exhausted —
 * instead of returning a torn mixed-generation snapshot.
 */
export function resolveCatalogSnapshotAction(
  startCatalogVersion: number,
  retryAttempt: number
): CatalogSnapshotAction {
  if (getModelCatalogCacheVersion() === startCatalogVersion) return "ok";
  return retryAttempt < MAX_CATALOG_SNAPSHOT_RETRIES ? "retry" : "conflict";
}

export function shouldRetryCatalogSnapshotBuild(
  startCatalogVersion: number,
  retryAttempt: number
): boolean {
  return resolveCatalogSnapshotAction(startCatalogVersion, retryAttempt) === "retry";
}

export function buildCatalogSnapshotConflictResponse(headers: Record<string, string>): Response {
  return Response.json(
    {
      error: {
        message: "Model catalog snapshot changed during build; please retry",
        type: "server_error",
        code: "catalog_snapshot_conflict",
      },
    },
    {
      status: 503,
      headers: {
        "Retry-After": "1",
        ...headers,
      },
    }
  );
}

export function finalizeWithCatalogSnapshotGuard(
  startCatalogVersion: number,
  retryAttempt: number,
  headers: Record<string, string>,
  onRetry: () => Promise<Response>,
  onFinalize: () => Response | Promise<Response>
): Response | Promise<Response> {
  const action = resolveCatalogSnapshotAction(startCatalogVersion, retryAttempt);
  if (action === "retry") return onRetry();
  if (action === "conflict") return buildCatalogSnapshotConflictResponse(headers);
  return onFinalize();
}

export function createBulkHiddenModelChecker(params: {
  hiddenModelsByProvider: ReadonlyMap<string, ReadonlySet<string>>;
  explicitHiddenModelsByProvider: ReadonlyMap<string, ReadonlySet<string>>;
  resolveCanonicalProviderId: (providerKey: string) => string;
  providerIdToAlias: Record<string, string | undefined>;
  providerIdToPrefix: Record<string, string | undefined>;
}) {
  const mergedHiddenCache = new Map<string, Set<string>>();
  return (
    providerKey: string | null | undefined,
    modelId: string,
    canonicalProviderId?: string | null,
    options?: { explicitOnly?: boolean }
  ): boolean => {
    if (!providerKey || !modelId) return false;
    const canonical = canonicalProviderId || params.resolveCanonicalProviderId(providerKey);
    const alias =
      params.providerIdToAlias[canonical] || params.providerIdToAlias[providerKey] || undefined;
    const nodePrefix =
      params.providerIdToPrefix[providerKey] || params.providerIdToPrefix[canonical];
    const keysToCheck = [providerKey, canonical, alias, nodePrefix].filter((k): k is string =>
      Boolean(k)
    );
    const cacheKey = `${options?.explicitOnly ? "e:" : "a:"}${keysToCheck.join("\x1f")}`;
    let merged = mergedHiddenCache.get(cacheKey);
    if (!merged) {
      const hiddenMap = options?.explicitOnly
        ? params.explicitHiddenModelsByProvider
        : params.hiddenModelsByProvider;
      merged = mergeHiddenModelSets(keysToCheck.map((key) => hiddenMap.get(key)));
      mergedHiddenCache.set(cacheKey, merged);
    }
    return isHiddenModelMatch(merged, modelId);
  };
}
