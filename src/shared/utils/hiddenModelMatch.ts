/**
 * Vendor-slug-aware hidden-model matching.
 *
 * Passthrough aggregators (Kilo Code, OpenRouter, …) list models under a vendor
 * namespace (`anthropic/claude-fable-5`), so the provider-detail eye toggle stores
 * the hidden flag under that qualified id. Alias-backed catalog rows and alias
 * targets, however, may carry only the bare tail (`kc/claude-fable-5` →
 * `claude-fable-5`). An exact Set lookup misses that pairing and the hidden model
 * leaks into `/v1/models` (and fans out into Claude effort variants).
 *
 * Matching rules for a provider's hidden set:
 *  a) exact id match;
 *  b) a vendor-qualified id (`v/t`) matches a hidden bare tail `t`. When `t` was
 *     explicitly hidden (registered by `buildHiddenModelSet`) it always matches.
 *     Otherwise `t` may be a tail derived from a *different* vendor's `u/t`; if the
 *     set holds any such `u/t`, `t` must not hide `v/t` (cross-vendor collision guard);
 *  c) a bare id (`t`) matches any hidden vendor-qualified `x/t`.
 * An id with its own explicit "visible" entry (registered by `buildHiddenModelSet`)
 * is never hidden by the b/c bridges — the user's explicit choice wins.
 * Exact-only ids (discovery defaults, `defaultHidden: true`) hide only themselves:
 * they never take part in the b/c bridges in either direction.
 */

import { getProviderStorageKeys } from "./providerStorageKeys";

/** Last `/`-separated segment of a model id (the id itself when it has no slash). */
export function modelSlugTail(modelId: string): string {
  const slash = modelId.lastIndexOf("/");
  return slash >= 0 ? modelId.slice(slash + 1) : modelId;
}

// Per-set index: tail → vendor-qualified hidden ids carrying that tail. Built once
// per Set instance (catalog builds reuse one map for thousands of lookups).
const tailIndexCache = new WeakMap<ReadonlySet<string>, Map<string, string[]>>();
// Ids explicitly marked visible for the provider a hidden set was built for.
const explicitVisibleBySet = new WeakMap<ReadonlySet<string>, ReadonlySet<string>>();
// Bare ids explicitly hidden (not derived from a qualified sibling) for that set.
const explicitHiddenTailsBySet = new WeakMap<ReadonlySet<string>, ReadonlySet<string>>();
// Hidden ids that match exactly only (never bridged) for that set.
const exactOnlyBySet = new WeakMap<ReadonlySet<string>, ReadonlySet<string>>();
// Raw pre-expansion visibility & exact-only provenance so mergeHiddenModelSets
// merges flags first and rebuilds derived bare tails once from surviving hides.
const rawVisibilityBySet = new WeakMap<ReadonlySet<string>, ReadonlyMap<string, boolean>>();
const rawExactOnlyBySet = new WeakMap<ReadonlySet<string>, ReadonlySet<string>>();
// #7364 case-insensitive explicit custom-row fallback (`false` beats `true`).
const customLowerBySet = new WeakMap<ReadonlySet<string>, ReadonlyMap<string, boolean>>();
const rawCustomIdsBySet = new WeakMap<ReadonlySet<string>, ReadonlySet<string>>();

function getTailIndex(hiddenSet: ReadonlySet<string>): Map<string, string[]> {
  let index = tailIndexCache.get(hiddenSet);
  if (index) return index;
  index = new Map<string, string[]>();
  const exactOnly = exactOnlyBySet.get(hiddenSet);
  for (const id of hiddenSet) {
    if (!id.includes("/") || exactOnly?.has(id)) continue;
    const tail = modelSlugTail(id);
    if (!tail) continue;
    const list = index.get(tail);
    if (list) list.push(id);
    else index.set(tail, [id]);
  }
  tailIndexCache.set(hiddenSet, index);
  return index;
}

/** Rule b: a vendor-qualified `modelId` (not itself in the set) against its hidden bare tail. */
function isHiddenByBareTail(hiddenSet: ReadonlySet<string>, modelId: string): boolean {
  const tail = modelSlugTail(modelId);
  if (!tail || !hiddenSet.has(tail)) return false;
  // An explicitly hidden bare tail hides every vendor's `x/<tail>`.
  if (explicitHiddenTailsBySet.get(hiddenSet)?.has(tail)) return true;
  // A bare exact-only hide never bridges onto a qualified `x/<tail>`.
  if (exactOnlyBySet.get(hiddenSet)?.has(tail)) return false;
  // Possibly derived tail: `modelId` itself is not in the set, so any qualified
  // entry with this tail belongs to another vendor → ambiguous.
  return (getTailIndex(hiddenSet).get(tail)?.length ?? 0) === 0;
}

/**
 * Unified 5-step visibility check across all readers:
 *   1. Exact explicit hide (`defaultHidden !== true`).
 *   2. Exact explicit visible (`isHidden: false`).
 *   3. Vendor-slug bridging over explicit entries only.
 *   4. `#7364` case-insensitive explicit custom-row fallback (`false` beats `true`).
 *   5. Exact-only discovery default (`defaultHidden === true`).
 */
export function isHiddenModelMatch(
  hiddenSet: ReadonlySet<string> | null | undefined,
  modelId: string
): boolean {
  if (
    !hiddenSet ||
    (hiddenSet.size === 0 && (customLowerBySet.get(hiddenSet)?.size ?? 0) === 0) ||
    !modelId
  ) {
    return false;
  }
  if (hiddenSet.has(modelId) && !exactOnlyBySet.get(hiddenSet)?.has(modelId)) return true;
  if (explicitVisibleBySet.get(hiddenSet)?.has(modelId)) return false;
  if (
    modelId.includes("/")
      ? isHiddenByBareTail(hiddenSet, modelId)
      : getTailIndex(hiddenSet).has(modelId)
  ) {
    return true;
  }
  const lowerVis = customLowerBySet.get(hiddenSet)?.get(modelId.toLowerCase());
  if (lowerVis !== undefined) return lowerVis;
  return hiddenSet.has(modelId);
}

/**
 * Expand a provider's explicit visibility map (model id → isHidden) into its hidden
 * set: every explicitly hidden id, plus the bare tail of each hidden vendor-qualified
 * id — unless that tail carries its own explicit visibility entry, which wins.
 * Hidden ids in `options.exactOnlyIds` are added as-is, with no tail and no bridging.
 */
export function buildHiddenModelSet(
  visibility: ReadonlyMap<string, boolean>,
  options?: {
    exactOnlyIds?: ReadonlySet<string>;
    customLower?: ReadonlyMap<string, boolean>;
    customIds?: ReadonlySet<string>;
  }
): Set<string> {
  const hidden = new Set<string>();
  const explicitVisible = new Set<string>();
  const explicitHiddenTails = new Set<string>();
  const exactOnly = new Set<string>();
  for (const [modelId, isHidden] of visibility) {
    if (!isHidden) {
      explicitVisible.add(modelId);
      continue;
    }
    hidden.add(modelId);
    if (options?.exactOnlyIds?.has(modelId)) {
      exactOnly.add(modelId);
    } else if (modelId.includes("/")) {
      const tail = modelSlugTail(modelId);
      if (tail && !visibility.has(tail)) hidden.add(tail);
    } else {
      explicitHiddenTails.add(modelId);
    }
  }
  if (explicitVisible.size > 0) explicitVisibleBySet.set(hidden, explicitVisible);
  if (explicitHiddenTails.size > 0) explicitHiddenTailsBySet.set(hidden, explicitHiddenTails);
  if (exactOnly.size > 0) {
    exactOnlyBySet.set(hidden, exactOnly);
    rawExactOnlyBySet.set(hidden, exactOnly);
  }
  if (options?.customLower && options.customLower.size > 0) {
    customLowerBySet.set(hidden, new Map(options.customLower));
  }
  if (options?.customIds && options.customIds.size > 0) {
    rawCustomIdsBySet.set(hidden, new Set(options.customIds));
  }
  rawVisibilityBySet.set(hidden, new Map(visibility));
  return hidden;
}

/** Whether `hiddenSet` carries explicit `isHidden: false` visibility overrides. */
export function hasExplicitVisibleEntries(
  hiddenSet: ReadonlySet<string> | null | undefined
): boolean {
  return Boolean(hiddenSet && (explicitVisibleBySet.get(hiddenSet)?.size ?? 0) > 0);
}

/** Whether `hiddenSet` carries `#7364` case-insensitive custom-row fallback entries. */
export function hasCustomLowerEntries(hiddenSet: ReadonlySet<string> | null | undefined): boolean {
  return Boolean(hiddenSet && (customLowerBySet.get(hiddenSet)?.size ?? 0) > 0);
}

/** Whether `modelId` won as explicitly visible (`isHidden: false`) in `hiddenSet`. */
export function isModelExplicitlyVisibleInSet(
  hiddenSet: ReadonlySet<string> | null | undefined,
  modelId: string
): boolean {
  return Boolean(hiddenSet && modelId && explicitVisibleBySet.get(hiddenSet)?.has(modelId));
}

/**
 * Merge multiple per-key hidden sets (e.g. canonical + alias keys) into one
 * combined set by merging raw visibility flags first and rebuilding derived
 * bare tails once from surviving hides. Precedence is order-independent:
 *   1. Explicit entries (isHidden: false or non-exactOnly isHidden: true) beat exactOnly.
 *   2. Explicit isHidden: false beats explicit isHidden: true.
 *   3. Exact-only (defaultHidden) hides survive only when no explicit entry exists.
 *   4. `#7364` customLower entries reconcile against merged explicit visibility (`false` beats `true`).
 */
export function mergeHiddenModelSets(sets: Iterable<ReadonlySet<string> | undefined>): Set<string> {
  const inputSets = [...sets].filter((s): s is ReadonlySet<string> => Boolean(s));
  if (inputSets.length === 0) return new Set();

  const explicitVisibility = new Map<string, boolean>();
  const exactOnlyHidden = new Set<string>();
  const mergedCustomIds = new Set<string>();
  const mergedCustomLower = new Map<string, boolean>();

  for (const set of inputSets) {
    const rawCustomIds = rawCustomIdsBySet.get(set);
    if (rawCustomIds) {
      for (const id of rawCustomIds) mergedCustomIds.add(id);
    } else {
      const lowerMap = customLowerBySet.get(set);
      if (lowerMap) {
        for (const [lower, isHidden] of lowerMap) {
          if (!isHidden || mergedCustomLower.get(lower) !== false) {
            mergedCustomLower.set(lower, isHidden);
          }
        }
      }
    }

    const rawVis = rawVisibilityBySet.get(set);
    if (rawVis) {
      const rawExact = rawExactOnlyBySet.get(set);
      for (const [id, isHidden] of rawVis) {
        if (isHidden && rawExact?.has(id)) {
          exactOnlyHidden.add(id);
        } else if (!isHidden) {
          explicitVisibility.set(id, false);
        } else if (explicitVisibility.get(id) !== false) {
          explicitVisibility.set(id, true);
        }
      }
      continue;
    }

    // Fallback for ad-hoc raw Set inputs not constructed via buildHiddenModelSet.
    const expVis = explicitVisibleBySet.get(set);
    if (expVis) {
      for (const id of expVis) explicitVisibility.set(id, false);
    }
    const exOnly = exactOnlyBySet.get(set);
    for (const id of set) {
      if (exOnly?.has(id)) {
        exactOnlyHidden.add(id);
      } else if (explicitVisibility.get(id) !== false) {
        explicitVisibility.set(id, true);
      }
    }
  }

  for (const id of mergedCustomIds) {
    const resolved = explicitVisibility.get(id);
    if (resolved === undefined) continue;
    const lower = id.toLowerCase();
    if (!resolved || mergedCustomLower.get(lower) !== false) {
      mergedCustomLower.set(lower, resolved);
    }
  }

  const mergedVisibility = new Map<string, boolean>(explicitVisibility);
  const mergedExactOnly = new Set<string>();
  for (const id of exactOnlyHidden) {
    if (!mergedVisibility.has(id)) {
      mergedVisibility.set(id, true);
      mergedExactOnly.add(id);
    }
  }

  return buildHiddenModelSet(mergedVisibility, {
    ...(mergedExactOnly.size > 0 ? { exactOnlyIds: mergedExactOnly } : {}),
    ...(mergedCustomLower.size > 0 ? { customLower: mergedCustomLower } : {}),
    ...(mergedCustomIds.size > 0 ? { customIds: mergedCustomIds } : {}),
  });
}

/** Resolve and merge hidden sets across all storage keys for `providerId` (plus optional extras). */
export function resolveProviderHiddenSet(
  hiddenModelsMap: ReadonlyMap<string, ReadonlySet<string>>,
  providerId: string,
  extraKeys?: readonly (string | null | undefined)[]
): Set<string> {
  const keys = new Set<string>(getProviderStorageKeys(providerId));
  if (extraKeys) {
    for (const key of extraKeys) {
      if (typeof key === "string" && key.length > 0) keys.add(key);
    }
  }
  const sets: ReadonlySet<string>[] = [];
  for (const key of keys) {
    const set = hiddenModelsMap.get(key);
    if (set) sets.push(set);
  }
  return mergeHiddenModelSets(sets);
}
