import { NextResponse } from "next/server";
import { getRegistryEntry } from "@omniroute/open-sse/config/providerRegistry.ts";
import { filterChatSelectableModels } from "@omniroute/open-sse/services/modelEndpointPolicy.ts";
import { filterSelectableModels } from "@omniroute/open-sse/services/modelLifecycle.ts";
import { getHiddenModelIdSetAcrossKeysSync } from "@/lib/db/models";
import { getProviderStorageKeysRequestedFirst } from "@/shared/utils/providerStorageKeys";
import { getSettings } from "@/lib/db/settings";
import { getStaticModelsForProvider } from "@/lib/providers/staticModels";
import { SAFE_OUTBOUND_FETCH_PRESETS, safeOutboundFetch } from "@/shared/network/safeOutboundFetch";
import { getProviderOutboundGuard } from "@/shared/network/outboundUrlGuardPolicy";
import { getModelsByProviderId } from "@/shared/constants/models";
import { NOAUTH_PROVIDERS } from "@/shared/constants/providers";
import { isProviderBlockedByIdOrAlias } from "@/shared/utils/noAuthProviders";
import { mergeLocalCatalogModels } from "./discovery/helpers";

export function normalizeDiscoveryResponseModels(
  models: readonly unknown[]
): Array<Record<string, unknown> & { id: string }> {
  const deduped = new Map<string, Record<string, unknown> & { id: string }>();
  for (const entry of models) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const record = entry as Record<string, unknown>;
    const rawId = typeof record.id === "string" ? record.id.trim() : "";
    const fallbackName = typeof record.name === "string" ? record.name.trim() : "";
    const fallbackModel = typeof record.model === "string" ? record.model.trim() : "";
    const normalizedId = rawId || fallbackName || fallbackModel;
    if (!normalizedId) continue;
    deduped.set(
      normalizedId,
      record.id === normalizedId
        ? (record as Record<string, unknown> & { id: string })
        : { ...record, id: normalizedId }
    );
  }
  return Array.from(deduped.values());
}

export function filterOutHiddenModelsForProvider<T extends { id?: unknown }>(
  provider: string,
  models: readonly T[]
): T[] {
  const storageKeys = getProviderStorageKeysRequestedFirst(provider);
  const candidateIds = models
    .map((m) => (typeof m?.id === "string" ? m.id.trim() : ""))
    .filter(Boolean);
  const hiddenIds = getHiddenModelIdSetAcrossKeysSync(storageKeys, candidateIds);
  return models.filter((m) => typeof m?.id !== "string" || !hiddenIds.has(m.id.trim()));
}

export function filterModelsForRoute<
  T extends { id: string; supportedEndpoints?: readonly string[] },
>(provider: string, models: readonly T[], chatOnly: boolean): T[] {
  const selectable = filterSelectableModels(provider, models);
  return chatOnly ? filterChatSelectableModels(provider, selectable) : selectable;
}

/** The no-auth provider a models request targets, by provider id or by its connection's provider. */
export function resolveNoAuthProviderId(
  id: string,
  connectionProvider: string | null
): string | null {
  const noAuth = NOAUTH_PROVIDERS as Record<string, { noAuth?: boolean }>;
  if (noAuth[id]?.noAuth === true) return id;
  return connectionProvider && noAuth[connectionProvider]?.noAuth === true
    ? connectionProvider
    : null;
}

function toLiveModel(item: Record<string, unknown>): { id: string; name: string } | null {
  const itemId = typeof item.id === "string" ? item.id.trim() : "";
  if (!itemId) return null;
  const itemName =
    typeof item.display_name === "string"
      ? item.display_name
      : typeof item.name === "string"
        ? item.name
        : itemId;
  return { id: itemId, name: itemName };
}

async function fetchLiveNoAuthModels(
  modelsUrl: string,
  providerId: string,
  connectionId: string,
  excludeHidden: boolean,
  chatOnly: boolean
): Promise<NextResponse | null> {
  try {
    const liveResponse = await safeOutboundFetch(modelsUrl, {
      ...SAFE_OUTBOUND_FETCH_PRESETS.modelsDiscovery,
      guard: getProviderOutboundGuard(),
      method: "GET",
      headers: { "Content-Type": "application/json" },
    });
    if (!liveResponse.ok) return null;

    const data = await liveResponse.json();
    const dedupedLive = new Map<string, { id: string; name: string }>();
    for (const item of (data.data || data.models || []) as Array<Record<string, unknown>>) {
      const model = toLiveModel(item);
      if (model) dedupedLive.set(model.id, model);
    }
    const liveModels = Array.from(dedupedLive.values());
    if (liveModels.length === 0) return null;

    const selectable = filterModelsForRoute(providerId, liveModels, chatOnly);
    const visible = excludeHidden
      ? filterOutHiddenModelsForProvider(providerId, selectable)
      : selectable;
    return NextResponse.json({
      provider: providerId,
      connectionId,
      models: visible,
      source: "upstream",
    });
  } catch {
    return null;
  }
}

export async function buildNoAuthModelsResponse(
  providerId: string,
  connectionId: string,
  excludeHidden: boolean,
  chatOnly: boolean
) {
  if (isProviderBlockedByIdOrAlias(providerId, (await getSettings()).blockedProviders)) {
    return NextResponse.json({ error: "Provider is disabled" }, { status: 403 });
  }

  const registryEntry = getRegistryEntry(providerId);
  const modelsUrl =
    typeof registryEntry?.modelsUrl === "string" && registryEntry.modelsUrl.length > 0
      ? registryEntry.modelsUrl
      : null;
  if (modelsUrl) {
    const live = await fetchLiveNoAuthModels(
      modelsUrl,
      providerId,
      connectionId,
      excludeHidden,
      chatOnly
    );
    if (live) return live;
  }

  const catalog = mergeLocalCatalogModels(
    getModelsByProviderId(providerId) || [],
    getStaticModelsForProvider(providerId) || []
  ).map((model) => ({ id: model.id, name: model.name || model.id }));
  const selectable = filterModelsForRoute(providerId, catalog, chatOnly);
  const visible = excludeHidden
    ? filterOutHiddenModelsForProvider(providerId, selectable)
    : selectable;
  return NextResponse.json({
    provider: providerId,
    connectionId,
    models: visible,
    source: "local_catalog",
  });
}
