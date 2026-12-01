import type { EmbeddingProvider } from "@omniroute/open-sse/config/embeddingRegistry.ts";
import { isModelSupportedOnSurface } from "@omniroute/open-sse/services/modelEndpointPolicy.ts";
import { resolveEmbeddingsUpstreamUrl } from "@omniroute/open-sse/utils/urlSanitize.ts";
import { getSyncedAvailableModelsByConnection, type SyncedAvailableModel } from "@/lib/db/models";
import { getCachedRawProviderConnections } from "@/lib/db/readCache";
import {
  LOCAL_PROVIDERS,
  isLocalProvider,
  isSelfHostedChatProvider,
  resolveProviderId,
} from "@/shared/constants/providers";
import { exactOrOllamaLatestCandidates } from "./localModelCandidates";

export type LocalSyncedEndpointRoute = {
  provider: string;
  model: string;
  connectionIds: string[];
  /** Only disabled hosts advertise the model and none is active: the request fails closed. */
  blockedByDisabledHost?: true;
};

type SyncedEndpoint = "embeddings" | "images" | "videos";

/** The dashboard stores LM Studio as "lm-studio"; older rows may use its "lmstudio" alias. */
function localProviderStorageIds(providerId: string): readonly string[] {
  return providerId === "lm-studio" || providerId === "lmstudio"
    ? ["lm-studio", "lmstudio"]
    : [providerId];
}

/** Every configured (active and disabled) connection row of a local provider. */
async function readConfiguredConnectionRows(providerId: string): Promise<unknown[]> {
  const results = await Promise.all(
    localProviderStorageIds(providerId).map((id) =>
      getCachedRawProviderConnections({ provider: id })
    )
  );
  return results.flatMap((rows) => (Array.isArray(rows) ? rows : []));
}

/** A configured local provider must fail closed instead of using the keyless default. */
export async function hasConfiguredLocalProviderConnections(providerId: string): Promise<boolean> {
  return (await readConfiguredConnectionRows(providerId)).length > 0;
}

function partitionConnectionRows(rows: unknown[]) {
  const configuredIds = new Set<string>();
  const activeIds = new Set<string>();
  for (const row of rows) {
    const { id, isActive } = (row ?? {}) as { id?: unknown; isActive?: unknown };
    if (typeof id !== "string" || id.length === 0) continue;
    configuredIds.add(id);
    if (isActive !== false && isActive !== 0) activeIds.add(id);
  }
  return { configuredIds, activeIds };
}

/** `model` is the full upstream id (the `provider/` prefix is already split off). */
function advertisesModel(
  provider: string,
  models: SyncedAvailableModel[],
  model: string,
  endpoint: SyncedEndpoint
): boolean {
  const candidates = exactOrOllamaLatestCandidates(provider, model);
  return models.some(
    (candidate) =>
      candidates.has(candidate.id) &&
      Boolean(candidate.supportedEndpoints?.length) &&
      isModelSupportedOnSurface(provider, candidate, endpoint)
  );
}

export async function resolveLocalSyncedEndpointRoute(
  modelStr: string,
  endpoint: SyncedEndpoint
): Promise<LocalSyncedEndpointRoute | null> {
  const slashIndex = modelStr.indexOf("/");
  if (slashIndex <= 0 || slashIndex === modelStr.length - 1) return null;

  const provider = resolveProviderId(modelStr.slice(0, slashIndex));
  const model = modelStr.slice(slashIndex + 1);
  if (!isSelfHostedChatProvider(provider)) return null;

  const [byConnection, rows] = await Promise.all([
    getSyncedAvailableModelsByConnection(provider),
    readConfiguredConnectionRows(provider),
  ]);
  // Orphan rows of deleted connections never scope (or block) the request.
  const { configuredIds, activeIds } = partitionConnectionRows(rows);
  const matchingIds = Object.entries(byConnection)
    .filter(([connectionId]) => configuredIds.has(connectionId))
    .filter(([, models]) => advertisesModel(provider, models, model, endpoint))
    .map(([connectionId]) => connectionId);
  const connectionIds = matchingIds.filter((id) => activeIds.has(id));
  if (connectionIds.length > 0) return { provider, model, connectionIds };
  // Only disabled hosts advertise it: never fall back to the keyless localhost default.
  if (matchingIds.length > 0 && activeIds.size === 0) {
    return { provider, model, connectionIds: [], blockedByDisabledHost: true };
  }
  return null;
}

function firstNonEmptyString(...values: unknown[]): string {
  for (const value of values) {
    if (typeof value === "string" && value.trim().length > 0) return value.trim();
  }
  return "";
}

/**
 * #11088 synced local endpoint route: the connection's baseUrl, else the local
 * provider default, else the registry URL — as an `/embeddings` URL, by the one
 * rule the embeddings handler also applies (resolveEmbeddingsUpstreamUrl): an
 * `/embeddings` URL is kept; a recognized API suffix (`/v1/chat/completions`,
 * `/api/chat`, `/v1`) collapses to `<root>/v1/embeddings`; a bare origin gets
 * `/v1/embeddings`; any other path (a reverse-proxy prefix such as
 * `https://host/openai`) is preserved and gets `/embeddings`.
 */
export function resolveSyncedEmbeddingsUrl(
  provider: string,
  configuredBaseUrl: unknown,
  registryBaseUrl: unknown
): string | null {
  const localDefault = (LOCAL_PROVIDERS as Record<string, { localDefault?: string }>)[
    resolveProviderId(provider)
  ]?.localDefault;
  const rawBaseUrl = firstNonEmptyString(configuredBaseUrl, localDefault, registryBaseUrl);
  return resolveEmbeddingsUpstreamUrl(rawBaseUrl) || null;
}

/**
 * Provider config for a synced local endpoint route. A keyless self-hosted host
 * (no token, and an auth-free connection, local provider or registry entry)
 * must not be forced through bearer auth, or the handler answers 401.
 */
export function buildSyncedEndpointProviderConfig(
  provider: string,
  credentials: Record<string, unknown>,
  registryConfig: EmbeddingProvider | null
): EmbeddingProvider | null {
  const psd = credentials.providerSpecificData as { baseUrl?: unknown } | undefined;
  const embeddingsUrl = resolveSyncedEmbeddingsUrl(provider, psd?.baseUrl, registryConfig?.baseUrl);
  if (!embeddingsUrl) return null;
  const token = firstNonEmptyString(credentials.apiKey, credentials.accessToken);
  const useNoAuth =
    !token &&
    (credentials.authType === "none" ||
      isLocalProvider(provider) ||
      registryConfig?.authType === "none");
  return {
    id: provider,
    baseUrl: embeddingsUrl,
    authType: useNoAuth ? "none" : "apikey",
    authHeader: useNoAuth ? "none" : "bearer",
    models: [],
    ...(registryConfig?.structuredInputProtocol
      ? { structuredInputProtocol: registryConfig.structuredInputProtocol }
      : {}),
  };
}
