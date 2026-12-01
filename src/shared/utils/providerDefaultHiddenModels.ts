/**
 * Client-safe predicate for the per-provider `providerDefaultHiddenModels`
 * setting (canonical provider id → boolean). Shared by the discovery write
 * paths (src/lib/providerModels/defaultHiddenModels.ts) and the dashboard toggle.
 */

import { getProviderAlias, resolveProviderId } from "@/shared/constants/providers";

export type ProviderDefaultHiddenModelsMap = Record<string, boolean>;

export function readProviderDefaultHiddenModelsMap(
  settings: Record<string, unknown> | null | undefined
): ProviderDefaultHiddenModelsMap {
  const map = settings?.providerDefaultHiddenModels;
  if (!map || typeof map !== "object" || Array.isArray(map)) return {};
  return Object.fromEntries(
    Object.entries(map as Record<string, unknown>).filter(
      (entry): entry is [string, boolean] => typeof entry[1] === "boolean"
    )
  );
}

/** Whether new models default to hidden for this provider (canonical id, then alias/raw id). */
export function isProviderDefaultHiddenModelsEnabled(
  settings: Record<string, unknown> | null | undefined,
  providerId: string
): boolean {
  if (!providerId) return false;
  const map = readProviderDefaultHiddenModelsMap(settings);
  const canonicalId = resolveProviderId(providerId);
  for (const key of [canonicalId, getProviderAlias(canonicalId), providerId]) {
    if (Object.prototype.hasOwnProperty.call(map, key)) return map[key] === true;
  }
  return false;
}
