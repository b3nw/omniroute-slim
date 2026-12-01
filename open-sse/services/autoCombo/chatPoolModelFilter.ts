/**
 * auto/* chat pools are built from the models the user actually has (synced +
 * custom). Self-hosted providers keep `["embeddings"]` / `["images"]` models in
 * that inventory (#11088), so only chat-selectable, non-hidden ids may enter.
 */
import { isHiddenModelMatch } from "@/shared/utils/hiddenModelMatch";
import { filterChatSelectableModels, isChatSelectableModel } from "../modelEndpointPolicy.ts";

type PoolModel = { id: string; supportedEndpoints?: string[] };
type SyncedByConnection = Record<string, readonly PoolModel[]>;

const OLLAMA_PROVIDER_IDS = new Set(["ollama-local", "ollama"]);
const LATEST_TAG = ":latest";

export function collectChatUserVisibleModelIds(
  providerId: string,
  syncedByConnection: SyncedByConnection,
  customModels: readonly PoolModel[],
  hiddenModels: ReadonlySet<string> | undefined
): Set<string> {
  const userVisibleIds = new Set<string>();
  const sources = [...Object.values(syncedByConnection), customModels];
  for (const models of sources) {
    for (const model of filterChatSelectableModels(providerId, models)) {
      if (model.id && !isHiddenModelMatch(hiddenModels, model.id)) userVisibleIds.add(model.id);
    }
  }
  return userVisibleIds;
}

/** Synced rows of the active connections only; orphan rows never shape a pool. */
function scopeSyncedByConnection(
  syncedByConnection: SyncedByConnection,
  activeConnectionIds: readonly string[] | undefined
): SyncedByConnection {
  if (!activeConnectionIds?.length) return syncedByConnection;
  const active = new Set(activeConnectionIds);
  return Object.fromEntries(Object.entries(syncedByConnection).filter(([id]) => active.has(id)));
}

/** Ollama serves `base` and `base:latest` as one model. */
function withOllamaLatestAliases(providerId: string, ids: Set<string>): Set<string> {
  if (!OLLAMA_PROVIDER_IDS.has(providerId)) return ids;
  for (const id of [...ids]) {
    if (id.endsWith(LATEST_TAG)) ids.add(id.slice(0, -LATEST_TAG.length));
    else if (!id.includes(":")) ids.add(`${id}${LATEST_TAG}`);
  }
  return ids;
}

/**
 * Fallback pool (the user has no chat model of their own): registry ids plus
 * connection default models, minus ids the user's catalog only knows as
 * non-chat (e.g. a vLLM default that was synced as `["embeddings"]`).
 */
export function buildChatFallbackPoolModelIds(
  providerId: string,
  registryModelIds: readonly string[],
  defaultModelIds: readonly string[],
  syncedByConnection: SyncedByConnection,
  customModels: readonly PoolModel[],
  activeConnectionIds?: readonly string[]
): string[] {
  const scoped = scopeSyncedByConnection(syncedByConnection, activeConnectionIds);
  const cataloged = [...Object.values(scoped).flat(), ...customModels].filter((m) => m?.id);
  const chatIds = withOllamaLatestAliases(
    providerId,
    new Set(cataloged.filter((m) => isChatSelectableModel(providerId, m)).map((m) => m.id))
  );
  const allIds = withOllamaLatestAliases(providerId, new Set(cataloged.map((m) => m.id)));
  const isKnownNonChat = (id: string) => allIds.has(id) && !chatIds.has(id);
  return Array.from(new Set([...registryModelIds, ...defaultModelIds])).filter(
    (id) => !isKnownNonChat(id) && isChatSelectableModel(providerId, { id })
  );
}

export interface ChatModelConnectionEligibilityParams {
  providerId: string;
  modelId: string;
  hasUserModels: boolean;
  /** This connection's own synced rows. */
  connSynced: readonly PoolModel[];
  customModels: readonly PoolModel[];
  defaultModel?: string | null;
  registryModelIdSet: ReadonlySet<string>;
}

/**
 * May this connection serve `modelId` in an auto/* chat pool? A connection whose own
 * catalog synced the id decides by that entry's chat surface (an embeddings-only
 * sibling never serves chat, even when a custom/default/registry id matches).
 * Otherwise user pools fall back to provider-wide chat custom models or the
 * connection's default; fallback pools to registry ids or the default.
 */
export function isConnectionEligibleForChatModel(
  params: ChatModelConnectionEligibilityParams
): boolean {
  const { providerId, modelId, hasUserModels, connSynced, customModels, defaultModel } = params;
  const candidates = withOllamaLatestAliases(providerId, new Set([modelId]));
  const matches = (models: readonly PoolModel[]) =>
    models.filter((m) => m?.id && candidates.has(m.id));
  const connMatches = matches(connSynced);
  if (connMatches.length > 0) return connMatches.some((m) => isChatSelectableModel(providerId, m));
  const trimmedDefault = typeof defaultModel === "string" ? defaultModel.trim() : "";
  const defaultMatches = trimmedDefault.length > 0 && candidates.has(trimmedDefault);
  if (!hasUserModels) return params.registryModelIdSet.has(modelId) || defaultMatches;
  const customMatches = matches(customModels);
  if (customMatches.some((m) => isChatSelectableModel(providerId, m))) return true;
  if (customMatches.length > 0) return false;
  return defaultMatches && isChatSelectableModel(providerId, { id: modelId });
}

/** auto/* pool ids for one provider: the user's chat models, else the filtered fallback. */
export function resolveChatPoolModels(
  providerId: string,
  syncedByConnection: SyncedByConnection,
  customModels: readonly PoolModel[],
  hiddenModels: ReadonlySet<string> | undefined,
  registryModelIds: readonly string[],
  defaultModelIds: readonly string[],
  activeConnectionIds?: readonly string[]
): { hasUserModels: boolean; modelIds: string[] } {
  const scoped = scopeSyncedByConnection(syncedByConnection, activeConnectionIds);
  const userVisibleIds = collectChatUserVisibleModelIds(
    providerId,
    scoped,
    customModels,
    hiddenModels
  );
  const hasUserModels = userVisibleIds.size > 0;
  const modelIds = hasUserModels
    ? Array.from(userVisibleIds)
    : buildChatFallbackPoolModelIds(
        providerId,
        registryModelIds,
        defaultModelIds,
        syncedByConnection,
        customModels,
        activeConnectionIds
      );
  return { hasUserModels, modelIds };
}
