/**
 * Pure provider storage-key and alias-target resolution helpers.
 *
 * Intentionally imports only `@/shared/constants/providers` (zero DB/I/O) so
 * both `src/` and `open-sse/` can share identical key-resolution semantics
 * without introducing import cycles.
 */

import { getProviderAlias, resolveProviderId } from "@/shared/constants/providers";

/** Storage keys a provider's rows may live under: canonical id, its alias, then the raw id. */
export function getProviderStorageKeys(providerId: string): string[] {
  const canonicalId = resolveProviderId(providerId);
  const keys = [canonicalId, getProviderAlias(canonicalId), providerId];
  return [
    ...new Set(keys.filter((key): key is string => typeof key === "string" && key.length > 0)),
  ];
}

/** Storage keys with the caller-requested key first, followed by canonical id and alias. */
export function getProviderStorageKeysRequestedFirst(providerId: string): string[] {
  const canonicalId = resolveProviderId(providerId);
  const keys = [providerId, canonicalId, getProviderAlias(canonicalId)];
  return [
    ...new Set(keys.filter((key): key is string => typeof key === "string" && key.length > 0)),
  ];
}

function extractPrefixedModelId(raw: string, keys: readonly string[]): string {
  const trimmed = raw.trim();
  const owner = keys.find((key) => trimmed.startsWith(`${key}/`));
  return owner ? trimmed.slice(owner.length + 1).trim() : "";
}

function aliasSingleTargetModelId(target: unknown, keys: readonly string[]): string {
  if (typeof target === "string") {
    return extractPrefixedModelId(target, keys);
  }
  if (!target || typeof target !== "object" || Array.isArray(target)) return "";
  const obj = target as { provider?: unknown; model?: unknown };
  const trimmedProvider = typeof obj.provider === "string" ? obj.provider.trim() : "";
  const trimmedModel = typeof obj.model === "string" ? obj.model.trim() : "";
  if (trimmedProvider) {
    return keys.includes(trimmedProvider) && trimmedModel ? trimmedModel : "";
  }
  if (trimmedModel) {
    return extractPrefixedModelId(trimmedModel, keys);
  }
  return "";
}

/**
 * Extract the model id from an alias target owned by one of `keys`.
 * Supports string (`"<key>/<model>"`), array (inspects `target[0]`), and
 * `{ provider, model }` or `{ model: "<key>/<model>" }` object shapes.
 */
export function aliasTargetModelId(target: unknown, keys: readonly string[]): string {
  if (Array.isArray(target)) {
    return target.length > 0 ? aliasSingleTargetModelId(target[0], keys) : "";
  }
  return aliasSingleTargetModelId(target, keys);
}

/** Collect all model ids referenced by `aliases` that belong to any key in `keys`. */
export function collectAliasModelIdsForKeys(
  aliases: Record<string, unknown>,
  keys: readonly string[]
): Set<string> {
  const ids = new Set<string>();
  for (const target of Object.values(aliases)) {
    const modelId = aliasTargetModelId(target, keys);
    if (modelId) ids.add(modelId);
  }
  return ids;
}
