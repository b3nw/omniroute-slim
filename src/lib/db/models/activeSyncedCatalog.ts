import { providerUsesAuthoritativeLiveCatalog } from "@omniroute/open-sse/config/providerRegistry";
import { PROVIDER_ID_TO_ALIAS } from "@omniroute/open-sse/config/providerModels.ts";
import { isRegisteredImageModel } from "@omniroute/open-sse/config/imageRegistry.ts";
import {
  getModelEndpointDecision,
  isChatEndpoint,
  isChatSelectableModel,
  isModelSupportedOnSurface,
  type ModelSurface,
} from "@omniroute/open-sse/services/modelEndpointPolicy.ts";
import {
  getSyncedAvailableModels,
  getSyncedAvailableModelsByConnection,
  type SyncedAvailableModel,
} from "../models";
import { getRawProviderConnections } from "../providers";
import { exactOrOllamaLatestCandidates } from "@/lib/providerModels/localModelCandidates";
import { getActiveSyncedModelSurfaceProviders } from "./syncedModelSurface";

export {
  getActiveSyncedModelSurfaceProviders,
  getActiveSyncedProvidersForSurface,
  type ActiveSyncedModelSurfaceProviders,
} from "./syncedModelSurface";

export type ActiveSyncedCatalog = {
  authoritative: boolean;
  models: SyncedAvailableModel[];
};

export type ActiveSyncedCatalogOptions = {
  surface?: ModelSurface;
  connectionIds?: Iterable<string>;
};

export type CollectModelsForConnectionsOptions = {
  providerId?: string | null;
  surface?: ModelSurface;
};

export type ProviderCatalogReconciliation = {
  providers: string[];
  excludedProviders: string[];
};

type ProviderConnectionRef = {
  id: string;
  provider: string;
};

type Row = SyncedAvailableModel;
type Entries = readonly Row[];
type ModelsByConnection = Record<string, Row[]>;
type ProviderRef = string | null | undefined;
type StringKey = "targetFormat" | "upstreamProtocol" | "defaultThinkingEffort" | "description";
type NumberKey = "inputTokenLimit" | "outputTokenLimit";
type FlagKey = "supportsThinking" | "supportsTools" | "supportsVideo" | "supportsVision";

const STRING_KEYS: StringKey[] = [
  "targetFormat",
  "upstreamProtocol",
  "defaultThinkingEffort",
  "description",
];
const NUMBER_KEYS: NumberKey[] = ["inputTokenLimit", "outputTokenLimit"];
const PREFER_TRUE_KEYS: FlagKey[] = ["supportsThinking", "supportsTools", "supportsVideo"];
const CHAT_API_FORMATS = new Set(["chat-completions", "responses"]);

function resolveStoredProviderId(aliasOrId: string): string {
  const normalized = aliasOrId.trim();
  if (!normalized) return "";
  if (Object.prototype.hasOwnProperty.call(PROVIDER_ID_TO_ALIAS, normalized)) {
    return normalized;
  }
  for (const [providerId, alias] of Object.entries(PROVIDER_ID_TO_ALIAS)) {
    if (alias === normalized) return providerId;
  }
  return normalized;
}

function readConnectionRef(connection: unknown): ProviderConnectionRef | null {
  if (!connection || typeof connection !== "object") return null;
  const { id, provider } = connection as { id?: unknown; provider?: unknown };
  if (typeof id !== "string" || id.length === 0) return null;
  if (typeof provider !== "string" || provider.length === 0) return null;
  return { id, provider };
}

function setDefined<K extends keyof Row>(target: Row, key: K, value: Row[K] | undefined): void {
  if (value !== undefined) target[key] = value;
}

function normalizeTaggedEndpoints(endpoints: readonly string[] | undefined): string[] {
  if (!Array.isArray(endpoints)) return [];
  const trimmed = endpoints.map((value) => (typeof value === "string" ? value.trim() : ""));
  return Array.from(new Set(trimmed.filter(Boolean)));
}

const sortedUnion = (lists: readonly (readonly string[])[]): string[] =>
  Array.from(new Set(lists.flat())).sort();

/** Drop a synthetic chat tag that provider policy overrides (e.g. OpenAI image/video). */
function filterSafeTaggedEndpoints(providerId: ProviderRef, modelId: string, endpoints: string[]) {
  const decision = getModelEndpointDecision(providerId, modelId, endpoints);
  if (decision.reason !== "provider-policy" || decision.chatSelectable) return endpoints;
  return endpoints.filter((endpoint) => !isChatEndpoint(endpoint));
}

/**
 * Beside an untagged (#11089, every-surface) sibling, tags survive only when they
 * explicitly opt a policy-excluded model into chat, or keep a registered image
 * model's explicit chat/responses tag (/v1/models `explicitlySupportsChat` parity).
 */
function keepTagsBesideUntagged(providerId: ProviderRef, modelId: string, safeUnion: string[]) {
  if (!getModelEndpointDecision(providerId, modelId, safeUnion).chatSelectable) return false;
  if (!getModelEndpointDecision(providerId, modelId, undefined).chatSelectable) return true;
  return (
    Boolean(providerId) &&
    safeUnion.some((endpoint) => endpoint === "chat" || endpoint === "responses") &&
    isRegisteredImageModel(providerId, modelId)
  );
}

function mergeSupportedEndpoints(providerId: ProviderRef, modelId: string, entries: Entries) {
  const tagged = entries
    .map((entry) => normalizeTaggedEndpoints(entry.supportedEndpoints))
    .filter((endpoints) => endpoints.length > 0);
  if (tagged.length === 0) return undefined;
  const hasUntagged = tagged.length < entries.length;
  const safe = sortedUnion(
    tagged.map((endpoints) => filterSafeTaggedEndpoints(providerId, modelId, endpoints))
  );
  const safeUnion = safe.length > 0 ? safe : sortedUnion(tagged);
  if (!hasUntagged) return safeUnion;
  return keepTagsBesideUntagged(providerId, modelId, safeUnion) ? safeUnion : undefined;
}

const trimFormat = (value: unknown) => (typeof value === "string" ? value.trim() : "");

/**
 * A chat format needs one voice among the chat-serving hosts (a non-chat sibling's
 * embeddings/images format never clears it); a non-chat format must be unanimous.
 */
function mergeApiFormat(providerId: ProviderRef, entries: Entries): string | undefined {
  const chatEntries = entries.filter((entry) => isChatSelectableModel(providerId, entry));
  const voters = chatEntries.length > 0 ? chatEntries : entries;
  const distinct = new Set(voters.map((entry) => trimFormat(entry.apiFormat)).filter(Boolean));
  if (distinct.size !== 1) return undefined;
  const [sole] = distinct;
  const unanimous = entries.every((entry) => trimFormat(entry.apiFormat) === sole);
  if (chatEntries.length === 0) return unanimous ? sole : undefined;
  if (CHAT_API_FORMATS.has(sole)) return sole;
  // A unanimous non-chat format survives only on legacy rows no host tags as chat.
  const taggedChat = entries.some((entry) => entry.supportedEndpoints?.some(isChatEndpoint));
  return unanimous && !taggedChat ? sole : undefined;
}

function mergeThinkingEfforts(entries: Entries): string[] | undefined {
  const efforts = entries.flatMap((entry) => entry.supportedThinkingEfforts ?? []);
  const unique = new Set(efforts.filter((effort) => typeof effort === "string" && effort));
  return unique.size > 0 ? Array.from(unique) : undefined;
}

function firstNonEmptyString(entries: Entries, key: StringKey): string | undefined {
  for (const entry of entries) {
    const value = entry[key];
    if (typeof value === "string" && value.trim().length > 0) return value.trim();
  }
  return undefined;
}

function firstFiniteNumber(entries: Entries, key: NumberKey): number | undefined {
  for (const entry of entries) {
    const value = entry[key];
    if (typeof value === "number" && Number.isFinite(value)) return value;
  }
  return undefined;
}

type BooleanKey = FlagKey | "alwaysThinking" | "isFree";
const hasFlag = (entries: Entries, key: BooleanKey, value: boolean) =>
  entries.some((entry) => entry[key] === value);

function anyTrue(entries: Entries, key: BooleanKey): true | undefined {
  return hasFlag(entries, key, true) ? true : undefined;
}

function preferTrue(entries: Entries, key: BooleanKey): boolean | undefined {
  if (hasFlag(entries, key, true)) return true;
  return hasFlag(entries, key, false) ? false : undefined;
}

/** Explicit paid evidence wins (#17121). */
function preferFalse(entries: Entries, key: BooleanKey): boolean | undefined {
  if (hasFlag(entries, key, false)) return false;
  return hasFlag(entries, key, true) ? true : undefined;
}

function preferredName(entries: Entries): string {
  const isDescriptive = (entry: Row) =>
    typeof entry.name === "string" &&
    entry.name.trim().length > 0 &&
    entry.name.trim() !== entry.id;
  return entries.find(isDescriptive)?.name ?? entries[0].name;
}

/** Merge one model id advertised by several connections, independent of their order. */
function mergeModelEntries(providerId: ProviderRef, entries: Entries): Row {
  if (entries.length === 1) return entries[0];
  const primary = entries[0];
  const merged: Row = { id: primary.id, name: preferredName(entries), source: primary.source };
  setDefined(merged, "apiFormat", mergeApiFormat(providerId, entries));
  const endpoints = mergeSupportedEndpoints(providerId, primary.id, entries);
  setDefined(merged, "supportedEndpoints", endpoints);
  setDefined(merged, "supportedThinkingEfforts", mergeThinkingEfforts(entries));
  for (const key of STRING_KEYS) setDefined(merged, key, firstNonEmptyString(entries, key));
  for (const key of NUMBER_KEYS) setDefined(merged, key, firstFiniteNumber(entries, key));
  for (const key of PREFER_TRUE_KEYS) setDefined(merged, key, preferTrue(entries, key));
  setDefined(merged, "supportsVision", anyTrue(entries, "supportsVision"));
  setDefined(merged, "alwaysThinking", anyTrue(entries, "alwaysThinking"));
  setDefined(merged, "isFree", preferFalse(entries, "isFree"));
  return merged;
}

function acceptsModel(model: Row | null | undefined, options: CollectModelsForConnectionsOptions) {
  if (!model?.id) return false;
  return !options.surface || isModelSupportedOnSurface(options.providerId, model, options.surface);
}

export function hasModelsForConnections(
  modelsByConnection: ModelsByConnection,
  connectionIds: Iterable<string>
): boolean {
  const hasModels = (id: string) => (modelsByConnection[id] || []).some((model) => model?.id);
  return Array.from(connectionIds).some(hasModels);
}

/**
 * Union the connections' catalogs. A surface filter applies to each connection's
 * own entry BEFORE grouping, so a sibling's tag never widens or narrows another
 * host's model; the surviving entries per id merge order-independently.
 */
export function collectModelsForConnections(
  modelsByConnection: ModelsByConnection,
  connectionIds: Iterable<string>,
  options: CollectModelsForConnectionsOptions = {}
): SyncedAvailableModel[] {
  const grouped = new Map<string, Row[]>();
  for (const connectionId of connectionIds) {
    for (const model of modelsByConnection[connectionId] || []) {
      if (!acceptsModel(model, options)) continue;
      let list = grouped.get(model.id);
      if (!list) {
        list = [];
        grouped.set(model.id, list);
      }
      list.push(model);
    }
  }
  return Array.from(grouped.values(), (entries) => mergeModelEntries(options.providerId, entries));
}

/**
 * No active connection carries a catalog, but a provider NODE can (nodes live in
 * `provider_nodes`, not `provider_connections`). Read the provider-wide set so node
 * runtime metadata survives (#9294: effort suffixes, context windows), and keep it
 * NON-authoritative so it never rejects a model as unavailable.
 */
async function readProviderNodeCatalog(
  storedProviderId: string,
  surface: ModelSurface | undefined
): Promise<ActiveSyncedCatalog> {
  const fallbackModels = await getSyncedAvailableModels(storedProviderId);
  const models = surface
    ? fallbackModels.filter((model) => isModelSupportedOnSurface(storedProviderId, model, surface))
    : fallbackModels;
  return { authoritative: false, models };
}

async function readActiveConnectionRefs(provider?: string): Promise<ProviderConnectionRef[]> {
  const filter = provider ? { provider, isActive: true } : { isActive: true };
  const rows = await getRawProviderConnections(filter, undefined, undefined, ["id", "provider"]);
  return rows.map(readConnectionRef).filter((ref): ref is ProviderConnectionRef => ref !== null);
}

function scopeConnectionIds(activeIds: string[], scope: Iterable<string> | undefined): string[] {
  if (scope === undefined) return activeIds;
  const scopedSet = new Set(scope);
  return activeIds.filter((id) => scopedSet.has(id));
}

/**
 * Return the merged synced catalog of active connections, optionally scoped to
 * `connectionIds` and filtered to a request `surface`. Authoritative only when a
 * candidate connection has a usable catalog; otherwise fails open to the registry.
 */
export async function getActiveSyncedCatalog(
  providerId: string,
  options: ActiveSyncedCatalogOptions = {}
): Promise<ActiveSyncedCatalog> {
  const storedProviderId = resolveStoredProviderId(providerId);
  if (!storedProviderId) return { authoritative: false, models: [] };
  try {
    const [refs, modelsByConnection] = await Promise.all([
      readActiveConnectionRefs(storedProviderId),
      getSyncedAvailableModelsByConnection(storedProviderId),
    ]);
    const activeIds = refs.map((ref) => ref.id);
    const candidateIds = scopeConnectionIds(activeIds, options.connectionIds);
    const authoritative = providerUsesAuthoritativeLiveCatalog(providerId);
    // Authoritative is decided on the UNFILTERED catalog: a surface with no match
    // yields an empty authoritative list, never a fail-open to the static registry.
    if (hasModelsForConnections(modelsByConnection, candidateIds)) {
      const collect = { providerId: storedProviderId, surface: options.surface };
      return {
        authoritative,
        models: collectModelsForConnections(modelsByConnection, candidateIds, collect),
      };
    }
    if (options.connectionIds === undefined) {
      return await readProviderNodeCatalog(storedProviderId, options.surface);
    }
    // A disabled/unknown pin while active siblings serve a live catalog matches nothing.
    const pinMissesLiveCatalog =
      candidateIds.length === 0 && hasModelsForConnections(modelsByConnection, activeIds);
    return { authoritative: authoritative && pinMissesLiveCatalog, models: [] };
  } catch {
    return { authoritative: false, models: [] };
  }
}

/**
 * Return non-empty synced catalogs grouped by provider, restricted to active
 * connections. This is the authoritative live source for /v1/models.
 */
export async function getAllActiveSyncedModels(): Promise<Record<string, SyncedAvailableModel[]>> {
  try {
    const connectionIdsByProvider = new Map<string, Set<string>>();
    for (const { id, provider } of await readActiveConnectionRefs()) {
      const ids = connectionIdsByProvider.get(provider) ?? new Set<string>();
      connectionIdsByProvider.set(provider, ids.add(id));
    }

    const result: Record<string, SyncedAvailableModel[]> = {};
    await Promise.all(
      Array.from(connectionIdsByProvider.entries()).map(async ([providerId, connectionIds]) => {
        const modelsByConnection = await getSyncedAvailableModelsByConnection(providerId);
        const models = collectModelsForConnections(modelsByConnection, connectionIds, {
          providerId,
        });
        if (models.length > 0) result[providerId] = models;
      })
    );
    return result;
  } catch {
    return {};
  }
}

/**
 * Remove static provider candidates whose active live catalog exists but does
 * not contain the requested model. Providers without a usable live catalog
 * retain their static fallback behavior.
 */
export async function reconcileProvidersWithActiveSyncedCatalog(
  providerIds: string[],
  modelId: string
): Promise<ProviderCatalogReconciliation> {
  const uniqueProviders = Array.from(
    new Set(
      providerIds.filter(
        (provider): provider is string => typeof provider === "string" && provider.length > 0
      )
    )
  );

  const states = await Promise.all(
    uniqueProviders.map(async (provider) => ({
      provider,
      catalog: await getActiveSyncedCatalog(provider),
    }))
  );

  const providers: string[] = [];
  const excludedProviders: string[] = [];

  for (const { provider, catalog } of states) {
    // Live = the exact id (or an Ollama `:latest` alias) served on the chat surface.
    const candidates = exactOrOllamaLatestCandidates(provider, modelId);
    const modelIsLive = catalog.models.some(
      (model) => candidates.has(model.id) && isModelSupportedOnSurface(provider, model, "chat")
    );
    // Cursor auto-router: always allow `auto` / router variants even if a stale live
    // catalog omitted them (AvailableModels / agent list often returns wire id
    // `default` only; listing injects `auto` + cost/balance/intelligence).
    const cursorAutoAllow =
      provider === "cursor" &&
      (modelId === "auto" ||
        modelId === "default" ||
        modelId === "auto-cost" ||
        modelId === "auto-balance" ||
        modelId === "auto-intelligence");

    if (!catalog.authoritative || modelIsLive || cursorAutoAllow) {
      providers.push(provider);
    } else {
      excludedProviders.push(provider);
    }
  }

  return { providers, excludedProviders };
}

/**
 * Active providers whose synced catalog carries `modelId` ONLY on non-chat
 * surfaces (e.g. an Ollama `["embeddings"]` model). Bare chat inference uses it
 * to reject the id instead of guessing a provider from its gpt-/claude- prefix.
 */
export async function getActiveNonChatSyncedProviders(modelId: string): Promise<string[]> {
  try {
    return getActiveSyncedModelSurfaceProviders(modelId).nonChatProviders;
  } catch {
    return [];
  }
}
