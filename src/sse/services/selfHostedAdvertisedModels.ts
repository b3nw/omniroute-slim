/**
 * #11089 + surface awareness: per-connection advertised-model gating for
 * self-hosted multi-host providers (ollama-local, lm-studio, vllm, ...).
 *
 * One provider id fans out to several independent hosts with genuinely
 * different inventories, so credential selection must drop hosts that never
 * advertised the requested model — for the surface the request is for. The
 * synced inventory keeps `supportedEndpoints`, so an `["embeddings"]` model never
 * routes to chat and a chat-only host is only "authoritative" for chat.
 *
 * Read-only: loads synced inventories and custom models, never connections.
 */
import {
  getCustomModels,
  getSyncedAvailableModelsByConnection,
  SYNCED_AVAILABLE_MODELS_MALFORMED,
  type SyncedAvailableModelsByConnection,
} from "@/lib/db/models";
import { isSelfHostedChatProvider } from "@/shared/constants/providers";
import { getConnectionAllowedModels } from "@/domain/connectionModelRules";
import { buildSelfHostedModelCandidates } from "@/lib/providerModels/localModelCandidates";
import {
  isChatEndpoint,
  isModelSupportedOnSurface,
  type ModelSurface,
} from "@omniroute/open-sse/services/modelEndpointPolicy.ts";

export { isModelSupportedOnSurface, type ModelSurface };

type SurfaceModel = { id: string; supportedEndpoints?: string[] };
type CustomSurfaceModel = SurfaceModel & { source?: unknown };

type ProviderAdvertisedInventory = {
  /** Non-empty synced inventories keyed by connection id. */
  byConnection: Map<string, SurfaceModel[]>;
  customModels: CustomSurfaceModel[];
  /** Active connection ids (pre-allowlist); orphan rows outside it never block a host. */
  activeConnectionIds?: ReadonlySet<string>;
};

/** Advertised inventory per self-hosted provider id; null = no filtering. */
export type SelfHostedAdvertisedInventory = Map<string, ProviderAdvertisedInventory>;

type AdvertisedConnection = { id: string; providerSpecificData?: unknown };

// Catalog sources written by /models import and model sync, not by an operator.
const IMPORTED_CUSTOM_MODEL_SOURCES = new Set(["imported", "api-sync", "auto-sync"]);

function isImportedCustomModelSource(source: unknown): boolean {
  return (
    typeof source === "string" && IMPORTED_CUSTOM_MODEL_SOURCES.has(source.trim().toLowerCase())
  );
}

function toSurfaceModels(value: unknown): CustomSurfaceModel[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (model): model is CustomSurfaceModel =>
      Boolean(model) && typeof (model as SurfaceModel).id === "string"
  );
}

async function loadProviderInventory(
  providerId: string
): Promise<ProviderAdvertisedInventory | null> {
  let synced: SyncedAvailableModelsByConnection;
  try {
    synced = await getSyncedAvailableModelsByConnection(providerId);
  } catch {
    return null;
  }
  // Malformed persisted rows: fail open for the whole provider.
  if (synced[SYNCED_AVAILABLE_MODELS_MALFORMED]) return null;
  const byConnection = new Map<string, SurfaceModel[]>();
  for (const [connectionId, models] of Object.entries(synced)) {
    const usable = toSurfaceModels(models);
    if (usable.length > 0) byConnection.set(connectionId, usable);
  }
  const customModels = await getCustomModels(providerId).then(toSurfaceModels, () => []);
  return { byConnection, customModels };
}

/**
 * Load synced inventories (full entries, endpoints included) and custom models
 * for the self-hosted providers among `connections`. Returns null — no
 * filtering — when there is no model to match or no candidate is self-hosted;
 * a provider whose rows are unreadable is skipped so it fails open. The
 * inventory is surface-agnostic; the surface is applied per connection by
 * isModelAdvertisedForConnectionSurface. `activeConnectionIds` scopes sibling
 * lookups so rows left by deleted/disabled connections cannot reject a host.
 */
export async function loadAdvertisedModelsForSelfHostedConnections(
  connections: ReadonlyArray<{ provider?: string | null }>,
  requestedModel: string | null,
  activeConnectionIds?: ReadonlySet<string>
): Promise<SelfHostedAdvertisedInventory | null> {
  if (!requestedModel) return null;
  const providers = new Set(
    connections
      .map((connection) => connection.provider)
      .filter((p): p is string => typeof p === "string" && isSelfHostedChatProvider(p))
  );
  if (providers.size === 0) return null;

  const inventory: SelfHostedAdvertisedInventory = new Map();
  await Promise.all(
    [...providers].map(async (providerId) => {
      const providerInventory = await loadProviderInventory(providerId);
      if (providerInventory)
        inventory.set(providerId, { ...providerInventory, activeConnectionIds });
    })
  );
  return inventory;
}

/** A host whose every synced entry is explicitly chat-only (a pre-#11088 stale row). */
function isChatOnlyInventory(models: readonly SurfaceModel[]): boolean {
  return (
    models.length > 0 &&
    models.every(
      (model) =>
        Array.isArray(model.supportedEndpoints) &&
        model.supportedEndpoints.length > 0 &&
        model.supportedEndpoints.every(isChatEndpoint)
    )
  );
}

function advertisesOnSurface(
  providerId: string,
  models: readonly SurfaceModel[],
  candidates: ReadonlySet<string>,
  surface: ModelSurface
): boolean {
  return models.some(
    (model) => candidates.has(model.id) && isModelSupportedOnSurface(providerId, model, surface)
  );
}

function isAdvertisedBySibling(
  providerInventory: ProviderAdvertisedInventory,
  connectionId: string,
  providerId: string,
  candidates: ReadonlySet<string>,
  surface: ModelSurface
): boolean {
  const { activeConnectionIds } = providerInventory;
  for (const [siblingId, models] of providerInventory.byConnection) {
    if (siblingId === connectionId) continue;
    if (activeConnectionIds && !activeConnectionIds.has(siblingId)) continue;
    if (advertisesOnSurface(providerId, models, candidates, surface)) return true;
  }
  return false;
}

export type AdvertisedForSurfaceParams = {
  connection: AdvertisedConnection;
  providerId: string;
  modelId: string | null;
  inventory: SelfHostedAdvertisedInventory | null;
  surface: ModelSurface;
};

/**
 * Does this connection advertise `modelId` for `surface`?
 *
 * - Fails open with no model, no inventory, a non-self-hosted provider, or an
 *   unsynced host (empty inventory = "unknown", not "does not have it").
 * - Operator intent wins: a connection allowlist (already enforced upstream) or
 *   a surface-compatible manual custom model permits the model. Imported custom
 *   models mirror one host's discovery, so they never override another host.
 * - A host with >= 1 surface-compatible entry is authoritative for that surface.
 * - A host with none is stale for embeddings/images only when its inventory is
 *   chat-only (a row from before re-sync): rejected when a sibling explicitly
 *   advertises the model there, else fail open. An images/embeddings/mixed host
 *   already reports non-chat surfaces, so it never fails open on another one.
 */
export function isModelAdvertisedForConnectionSurface(params: AdvertisedForSurfaceParams): boolean {
  const { connection, providerId, modelId, inventory, surface } = params;
  if (!modelId || !inventory || !isSelfHostedChatProvider(providerId)) return true;
  const providerInventory = inventory.get(providerId);
  const models = providerInventory?.byConnection.get(connection.id);
  if (!providerInventory || !models) return true;
  if (getConnectionAllowedModels(connection.providerSpecificData).length > 0) return true;

  const candidates = buildSelfHostedModelCandidates(providerId, modelId);
  const manualCustomModels = providerInventory.customModels.filter(
    (model) => !isImportedCustomModelSource(model.source)
  );
  if (advertisesOnSurface(providerId, manualCustomModels, candidates, surface)) {
    return true;
  }
  const surfaceModels = models.filter((model) =>
    isModelSupportedOnSurface(providerId, model, surface)
  );
  if (surfaceModels.length > 0) return surfaceModels.some((model) => candidates.has(model.id));
  if (surface === "chat" || !isChatOnlyInventory(models)) return false;
  return !isAdvertisedBySibling(providerInventory, connection.id, providerId, candidates, surface);
}
