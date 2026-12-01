import { getHiddenModelsByProvider } from "../../../src/lib/db/models";
import { resolveProviderId } from "@/shared/constants/providers";
import { isHiddenModelMatch, mergeHiddenModelSets } from "@/shared/utils/hiddenModelMatch";
import { getProviderStorageKeys } from "@/shared/utils/providerStorageKeys";
import { parseModel, resolveCanonicalProviderModel, resolveProviderModelAlias } from "../model.ts";
import type { HiddenModelsByProvider } from "./types.ts";

const mergedHiddenSetCache = new WeakMap<
  HiddenModelsByProvider,
  Map<string, ReadonlySet<string> | undefined>
>();

function getCachedProviderHiddenSet(
  hiddenModelsByProvider: HiddenModelsByProvider,
  resolvedProvider: string,
  providerId: string | null,
  parsedProvider: string | null | undefined,
  parsedProviderAlias: string | null | undefined
): ReadonlySet<string> | undefined {
  const cacheKey = [
    resolvedProvider,
    providerId ?? "",
    parsedProvider ?? "",
    parsedProviderAlias ?? "",
  ].join("\0");

  let byKey = mergedHiddenSetCache.get(hiddenModelsByProvider);
  if (byKey?.has(cacheKey)) {
    return byKey.get(cacheKey);
  }

  const keys = new Set<string>(getProviderStorageKeys(resolvedProvider));
  for (const extra of [providerId, parsedProvider, parsedProviderAlias]) {
    if (typeof extra === "string" && extra.length > 0) keys.add(extra);
  }

  let resolvedSet: ReadonlySet<string> | undefined;
  if (keys.size === 1) {
    const [onlyKey] = keys;
    resolvedSet = hiddenModelsByProvider.get(onlyKey);
  } else {
    const matchingSets: ReadonlySet<string>[] = [];
    for (const key of keys) {
      const set = hiddenModelsByProvider.get(key);
      if (set) matchingSets.push(set);
    }
    if (matchingSets.length === 0) {
      resolvedSet = undefined;
    } else if (matchingSets.length === 1) {
      resolvedSet = matchingSets[0];
    } else {
      resolvedSet = mergeHiddenModelSets(matchingSets);
    }
  }

  if (!byKey) {
    byKey = new Map();
    mergedHiddenSetCache.set(hiddenModelsByProvider, byKey);
  }
  byKey.set(cacheKey, resolvedSet);
  return resolvedSet;
}

export function isComboModelVisible(
  modelStr: string,
  providerId: string | null = null,
  hiddenModelsByProvider: HiddenModelsByProvider = getHiddenModelsByProvider()
): boolean {
  const parsed = parseModel(modelStr);
  const parsedCanonical =
    parsed.provider ??
    (parsed.providerAlias
      ? resolveCanonicalProviderModel(parsed.providerAlias, "__probe__").provider
      : null);
  // Explicit `providerId` is a storage identity (e.g. "opencode" vs "opencode-zen"),
  // never a user-typed routing prefix. Match dispatch parity (`chat.ts:983, 1452`):
  // if `providerId` merely repeats the prefix already encoded in `modelStr` and
  // routing resolves that prefix to a different canonical provider (e.g. legacy
  // `"opencode/big-pickle"` normalized with `providerId: "opencode"` -> `"opencode-zen"`),
  // do not override `parsedCanonical`.
  const rawSelectedProvider = providerId ? resolveProviderId(providerId) : null;
  const isInferredPrefixOverride =
    Boolean(providerId) &&
    modelStr.startsWith(`${providerId}/`) &&
    parsedCanonical !== null &&
    resolveProviderId(parsedCanonical) !== rawSelectedProvider;
  const selectedProvider = isInferredPrefixOverride ? null : rawSelectedProvider;
  const effectiveProviderId = isInferredPrefixOverride ? null : providerId;
  const matchesSelectedProvider =
    !selectedProvider ||
    (parsedCanonical !== null && resolveProviderId(parsedCanonical) === selectedProvider);
  const rawModel =
    effectiveProviderId && !matchesSelectedProvider ? modelStr : parsed.model || modelStr;
  let resolvedProvider: string | null;
  let resolvedModel: string | null;
  if (selectedProvider) {
    resolvedProvider = selectedProvider;
    resolvedModel = rawModel
      ? (resolveProviderModelAlias(selectedProvider, rawModel) ?? null)
      : null;
  } else {
    const resolved = resolveCanonicalProviderModel(
      parsed.providerAlias || parsed.provider,
      rawModel
    );
    resolvedProvider = resolved.provider;
    resolvedModel = resolved.model ?? null;
  }
  if (!resolvedProvider || !resolvedModel) return true;
  const resolvedCanonicalId = resolveProviderId(resolvedProvider);
  const parsedProviderForLookup =
    matchesSelectedProvider &&
    parsed.provider &&
    resolveProviderId(parsed.provider) === resolvedCanonicalId
      ? parsed.provider
      : null;
  const parsedAliasForLookup =
    matchesSelectedProvider &&
    parsed.providerAlias &&
    resolveProviderId(parsed.providerAlias) === resolvedCanonicalId
      ? parsed.providerAlias
      : null;
  const hiddenSet = getCachedProviderHiddenSet(
    hiddenModelsByProvider,
    resolvedProvider,
    effectiveProviderId,
    parsedProviderForLookup,
    parsedAliasForLookup
  );
  return !isHiddenModelMatch(hiddenSet, resolvedModel);
}
