/**
 * Pure visibility index builder shared by `compat.ts` and `models.ts`.
 *
 * Delegates directly to the unified 5-step matcher in `hiddenModelMatch.ts`
 * (`buildHiddenModelSet`, `mergeHiddenModelSets`, `isHiddenModelMatch`,
 * `isModelExplicitlyVisibleInSet`) so discovery, `getModelIsHidden`, alias sync,
 * combo builder, and `/v1/models` apply identical visibility rules:
 *   1. Exact explicit hide (`defaultHidden !== true`).
 *   2. Exact explicit visible (`isHidden: false`).
 *   3. Vendor-slug bridging over explicit entries only.
 *   4. `#7364` case-insensitive explicit custom-row fallback (`false` beats `true`).
 *   5. Exact-only discovery default (`defaultHidden === true`).
 */

import {
  buildHiddenModelSet,
  isHiddenModelMatch,
  isModelExplicitlyVisibleInSet,
  mergeHiddenModelSets,
} from "@/shared/utils/hiddenModelMatch";

export type VisibilityEntryLike = {
  id: string;
  isHidden?: unknown;
  defaultHidden?: unknown;
};

export function buildHiddenIndexAcrossKeys<
  TCustom extends VisibilityEntryLike,
  TCompat extends VisibilityEntryLike,
>(
  keys: readonly string[],
  customByKey: (key: string) => readonly TCustom[],
  compatByKey: (key: string) => readonly TCompat[]
) {
  const customExact = new Map<string, boolean>();
  const compatExplicit = new Map<string, boolean>();
  const compatDefault = new Map<string, boolean>();
  const perKeySets: Set<string>[] = [];

  for (const key of keys) {
    const visibility = new Map<string, boolean>();
    const defaultHiddenIds = new Set<string>();
    const customIds = new Set<string>();
    const keySourceIsCustom = new Map<string, boolean>();

    for (const entry of compatByKey(key)) {
      if (!entry || typeof entry.id !== "string" || entry.id.length === 0) continue;
      if (typeof entry.isHidden !== "boolean") continue;
      const hidden = entry.isHidden;
      const isDefaultHidden = hidden && entry.defaultHidden === true;
      visibility.set(entry.id, hidden);
      keySourceIsCustom.set(entry.id, false);
      if (isDefaultHidden) defaultHiddenIds.add(entry.id);
      else defaultHiddenIds.delete(entry.id);
    }

    for (const entry of customByKey(key)) {
      if (!entry || typeof entry.id !== "string" || entry.id.length === 0) continue;
      if (!Object.prototype.hasOwnProperty.call(entry, "isHidden")) continue;
      const hidden = Boolean(entry.isHidden);
      const isDefaultHidden = hidden && entry.defaultHidden === true;
      visibility.set(entry.id, hidden);
      keySourceIsCustom.set(entry.id, true);
      if (isDefaultHidden) {
        defaultHiddenIds.add(entry.id);
        customIds.delete(entry.id);
      } else {
        defaultHiddenIds.delete(entry.id);
        customIds.add(entry.id);
      }
    }

    for (const [id, hidden] of visibility) {
      if (defaultHiddenIds.has(id)) {
        if (!compatDefault.has(id)) compatDefault.set(id, hidden);
      } else if (keySourceIsCustom.get(id)) {
        if (!hidden || customExact.get(id) !== false) customExact.set(id, hidden);
      } else if (!hidden || compatExplicit.get(id) !== false) {
        compatExplicit.set(id, hidden);
      }
    }

    const customLower = new Map<string, boolean>();
    for (const id of customIds) {
      const val = visibility.get(id);
      if (val === undefined || defaultHiddenIds.has(id)) continue;
      const lower = id.toLowerCase();
      if (!val || customLower.get(lower) !== false) customLower.set(lower, val);
    }

    perKeySets.push(
      buildHiddenModelSet(visibility, {
        ...(defaultHiddenIds.size > 0 ? { exactOnlyIds: defaultHiddenIds } : {}),
        ...(customLower.size > 0 ? { customLower } : {}),
        ...(customIds.size > 0 ? { customIds } : {}),
      })
    );
  }

  const mergedHiddenSet = mergeHiddenModelSets(perKeySets);

  const resolveHidden = (id: string): boolean | undefined => {
    if (!id) return undefined;
    if (isHiddenModelMatch(mergedHiddenSet, id)) return true;
    if (isModelExplicitlyVisibleInSet(mergedHiddenSet, id)) return false;
    return undefined;
  };

  return { customExact, compatExplicit, compatDefault, mergedHiddenSet, resolveHidden };
}

export function createHiddenModelPredicateFromRows(
  rows: ReadonlyArray<{ namespace: string; key: string; value: string | null }>,
  keys: readonly string[]
): (modelId: string) => boolean {
  const customMap = new Map<string, VisibilityEntryLike[]>();
  const compatMap = new Map<string, VisibilityEntryLike[]>();
  for (const row of rows) {
    if (!row.value) continue;
    try {
      const parsed = JSON.parse(row.value);
      if (!Array.isArray(parsed)) continue;
      const entries = parsed.filter(
        (e): e is VisibilityEntryLike => !!e && typeof e === "object" && typeof e.id === "string"
      );
      if (row.namespace === "customModels") customMap.set(row.key, entries);
      else if (row.namespace === "modelCompatOverrides") compatMap.set(row.key, entries);
    } catch {
      // Ignore malformed rows
    }
  }
  const { resolveHidden } = buildHiddenIndexAcrossKeys(
    keys,
    (key) => customMap.get(key) ?? [],
    (key) => compatMap.get(key) ?? []
  );
  return (modelId: string) => resolveHidden(modelId) === true;
}
