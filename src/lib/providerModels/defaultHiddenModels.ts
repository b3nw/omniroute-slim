/**
 * Per-provider "hide newly discovered models by default" (settings key
 * `providerDefaultHiddenModels`, keyed by canonical provider id).
 *
 * Discovery/import write paths capture the provider-wide known model set after
 * upstream discovery returns and BEFORE persisting, then mark every genuinely new
 * id `{ isHidden: true, defaultHidden: true }` in `modelCompatOverrides` with one
 * batched, transactional write. Forward-only (already known ids, alias targets
 * and built-in catalog ids are never touched), exact-match only (`defaultHidden`
 * never bridges vendor slugs), and an explicit operator `isHidden` choice — in
 * particular `isHidden: false` — always wins over the default.
 */

import {
  getCustomModels,
  getModelAliases,
  getModelCompatOverrides,
  getModelIsHiddenAcrossKeys,
  getSyncedAvailableModels,
} from "@/lib/db/models";
import {
  applyDefaultHiddenCompatOverridesSync,
  collectKnownCustomLowerIdsSync,
  getOwnedCompatibleNodePrefixesSync,
  isOpenRouterOptInBaselineSeededSync,
  readSeenModelIdsForKey,
  recordSeenModelIdsSync,
  resolveAndApplyImportedCustomVisibilitySync,
} from "@/lib/db/models/compat";
import {
  readCachedOpenRouterCatalogModelIdsSync,
  readPendingOpenRouterSeenModelIdsSync,
} from "@/lib/catalog/openrouterCatalogCacheReader";
import { getSettings } from "@/lib/db/settings";
import { getStaticModelsForProvider } from "@/lib/providers/staticModels";
import { getModelsByProviderId, PROVIDER_MODELS } from "@/shared/constants/models";
import { resolveProviderId } from "@/shared/constants/providers";
import {
  aliasTargetModelId,
  collectAliasModelIdsForKeys,
  getProviderStorageKeys,
  getProviderStorageKeysRequestedFirst,
} from "@/shared/utils/providerStorageKeys";
import { getAllAudioModels } from "@omniroute/open-sse/config/audioRegistry.ts";
import { getAllEmbeddingModels } from "@omniroute/open-sse/config/embeddingRegistry.ts";
import { getAllImageModels } from "@omniroute/open-sse/config/imageRegistry.ts";
import { getAllModerationModels } from "@omniroute/open-sse/config/moderationRegistry.ts";
import { getAllMusicModels } from "@omniroute/open-sse/config/musicRegistry.ts";
import { getAllRerankModels } from "@omniroute/open-sse/config/rerankRegistry.ts";
import { getAllVideoModels } from "@omniroute/open-sse/config/videoRegistry.ts";
import { CODEX_NATIVE_UNPREFIXED_MODELS } from "@omniroute/open-sse/services/model.ts";
import { isProviderDefaultHiddenModelsEnabled } from "@/shared/utils/providerDefaultHiddenModels";

export {
  aliasTargetModelId,
  getProviderStorageKeys,
  getProviderStorageKeysRequestedFirst,
  isProviderDefaultHiddenModelsEnabled,
};

type SettingsLike = Record<string, unknown> | null | undefined;

function toModelIds(entries: unknown): string[] {
  if (!Array.isArray(entries)) return [];
  return entries
    .map((entry) =>
      entry && typeof entry === "object" ? (entry as { id?: unknown }).id : undefined
    )
    .filter((id): id is string => typeof id === "string" && id.length > 0);
}

function hasExplicitHiddenFlag(entry: unknown): boolean {
  return (
    !!entry &&
    typeof entry === "object" &&
    typeof (entry as { isHidden?: unknown }).isHidden === "boolean"
  );
}

function explicitHiddenIds(entries: unknown): string[] {
  return Array.isArray(entries) ? toModelIds(entries.filter(hasExplicitHiddenFlag)) : [];
}

/**
 * Ids /v1/models already lists for the provider from built-in catalogs: the
 * static chat/provider catalogs and the specialty registries (embedding, image,
 * rerank, audio, moderation, video, music). A discovery pass re-reporting one of
 * them is not "new": its compat flag is keyed like the built-in entry, so hiding
 * it would retroactively hide that listing. Both the bare and every
 * provider-qualified form are included.
 */
export function builtInCatalogModelIds(providerId: string): Set<string> {
  const keys = getProviderStorageKeys(providerId);
  const keySet = new Set(keys);
  const specialty: Array<{ id: string; provider: string }> = [
    ...getAllEmbeddingModels(),
    ...getAllImageModels(),
    ...getAllRerankModels(),
    ...getAllAudioModels(),
    ...getAllModerationModels(),
    ...getAllVideoModels(),
    ...getAllMusicModels(),
  ];
  const catalogIds = specialty.filter(({ provider }) => keySet.has(provider)).map(({ id }) => id);
  for (const key of keys) {
    const entries = [
      ...(PROVIDER_MODELS[key] ?? []),
      ...getModelsByProviderId(key),
      ...(getStaticModelsForProvider(key) ?? []),
    ];
    catalogIds.push(...toModelIds(entries));
  }
  if (resolveProviderId(providerId) === "codex") catalogIds.push(...CODEX_NATIVE_UNPREFIXED_MODELS);

  const ids = new Set<string>();
  for (const id of catalogIds) {
    const owner = keys.find((key) => id.startsWith(`${key}/`));
    const bareId = owner ? id.slice(owner.length + 1) : id;
    ids.add(id);
    ids.add(bareId);
    for (const key of keys) ids.add(`${key}/${bareId}`);
  }
  return ids;
}

/** Visibility of `modelId` under every storage key of `providerId` (canonical / alias / raw). */
export function isModelHiddenForProviderKeys(providerId: string, modelId: string): boolean {
  return getModelIsHiddenAcrossKeys(getProviderStorageKeysRequestedFirst(providerId), modelId);
}

/**
 * Provider-wide known model ids: synced models across ALL connections, custom
 * models, compat overrides carrying an explicit `isHidden`, and model ids that an
 * alias (`<key>/<model>` string, array `[target]`, or `{ provider?, model }` target)
 * already lists. Never scope this to one connection — a second connection must not
 * re-hide the first one's.
 */
export async function collectKnownModelIdsForProvider(providerId: string): Promise<Set<string>> {
  const known = new Set<string>();
  const keys = getProviderStorageKeys(providerId);
  for (const key of keys) {
    for (const id of readSeenModelIdsForKey(key)) known.add(id);
    for (const id of toModelIds(await getSyncedAvailableModels(key))) known.add(id);
    for (const id of toModelIds(await getCustomModels(key))) known.add(id);
    for (const id of explicitHiddenIds(getModelCompatOverrides(key))) known.add(id);
  }
  if (keys.includes("openrouter") && !isOpenRouterOptInBaselineSeededSync()) {
    for (const id of readCachedOpenRouterCatalogModelIdsSync()) known.add(id);
    for (const id of readPendingOpenRouterSeenModelIdsSync()) known.add(id);
  }
  const aliasKeys = Array.from(new Set([...keys, ...getOwnedCompatibleNodePrefixesSync(keys)]));
  for (const id of collectAliasModelIdsForKeys(await getModelAliases(), aliasKeys)) {
    known.add(id);
  }
  return known;
}

/**
 * Whether the provider default would hide `modelId`: the setting is on and the id
 * is neither previously known nor a built-in catalog id. Read before persisting.
 */
export async function shouldDefaultHideCandidate(
  providerId: string,
  previousKnownIds: ReadonlySet<string>,
  modelId: string,
  injectedSettings?: SettingsLike
): Promise<boolean> {
  const settings = injectedSettings ?? ((await getSettings()) as Record<string, unknown>);
  if (!isProviderDefaultHiddenModelsEnabled(settings, providerId) || modelId.length === 0) {
    return false;
  }
  if (previousKnownIds.has(modelId) || builtInCatalogModelIds(providerId).has(modelId)) {
    return false;
  }
  const knownCustomLower = collectKnownCustomLowerIdsSync(getProviderStorageKeys(providerId));
  return !knownCustomLower.has(modelId.toLowerCase());
}

/**
 * Resolve and persist an imported custom row's visibility in one synchronous
 * transaction (no await between the read and the write, so a concurrent operator
 * toggle is never overwritten). `shouldApplyDefaultHidden` comes from
 * {@link shouldDefaultHideCandidate}, read before the row was added.
 */
export function applyImportedCustomModelVisibility(
  providerId: string,
  modelId: string,
  shouldApplyDefaultHidden: boolean
) {
  return resolveAndApplyImportedCustomVisibilitySync({
    provider: providerId,
    canonicalId: resolveProviderId(providerId),
    providerKeys: getProviderStorageKeys(providerId),
    modelId,
    shouldApplyDefaultHidden,
  });
}

/**
 * Mark candidate ids that were not previously known as hidden (single batched
 * compat write). Returns the ids hidden by this call.
 */
export async function applyDefaultHiddenToNewDiscoveredModels(
  providerId: string,
  previousKnownIds: ReadonlySet<string>,
  candidateModelIds: readonly string[],
  injectedSettings?: SettingsLike
): Promise<Set<string>> {
  const canonicalId = resolveProviderId(providerId);
  const providerKeys = getProviderStorageKeys(providerId);
  // The only await: the compat read-modify-write below runs in one sync transaction.
  const settings = injectedSettings ?? ((await getSettings()) as Record<string, unknown>);
  if (!isProviderDefaultHiddenModelsEnabled(settings, providerId)) {
    if (candidateModelIds.length > 0) {
      recordSeenModelIdsSync(canonicalId, providerKeys, candidateModelIds);
    }
    return new Set();
  }

  const builtInIds = builtInCatalogModelIds(providerId);
  const knownCustomLower = collectKnownCustomLowerIdsSync(providerKeys);
  const newIds = new Set(
    candidateModelIds.filter(
      (id) =>
        typeof id === "string" &&
        id.length > 0 &&
        !previousKnownIds.has(id) &&
        !knownCustomLower.has(id.toLowerCase()) &&
        !builtInIds.has(id)
    )
  );
  if (newIds.size === 0) {
    if (candidateModelIds.length > 0) {
      recordSeenModelIdsSync(canonicalId, providerKeys, candidateModelIds);
    }
    return new Set();
  }

  return applyDefaultHiddenCompatOverridesSync({
    canonicalId,
    providerKeys,
    newIds,
    seenIds: candidateModelIds,
  });
}
