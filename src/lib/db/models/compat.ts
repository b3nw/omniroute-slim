/** db/models/compat.ts — model-compat overrides (normalizeToolCallId, per-protocol flags, upstream headers). */

import { getDbInstance } from "../core";
import {
  MODEL_COMPAT_PROTOCOL_KEYS,
  type ModelCompatProtocolKey,
} from "@/shared/constants/modelCompat";
import { isForbiddenUpstreamHeaderName } from "@/shared/constants/upstreamHeaders";
import { getKeyValue } from "./shared";
import { finishModelCatalogWriteWithBackup } from "./modelCatalogWriteSignals";
import { readModelAliasesSync } from "./readModelAliases";
import {
  collectAliasModelIdsForKeys,
  getProviderStorageKeys,
  getProviderStorageKeysRequestedFirst,
} from "@/shared/utils/providerStorageKeys";
import { resolveProviderId } from "@/shared/constants/providers";
import {
  isLegacyCompatibleNodePrefix,
  isReservedProviderPrefix,
} from "@/shared/constants/reservedProviderPrefixes";
import {
  readCachedOpenRouterCatalogModelIdsSync,
  readPendingOpenRouterSeenModelIdsSync,
} from "@/lib/catalog/openrouterCatalogCacheReader";
import { buildHiddenIndexAcrossKeys, createHiddenModelPredicateFromRows } from "./visibilityIndex";

export { createHiddenModelPredicateFromRows };

const OPENROUTER_OPTIN_SEEDED_NAMESPACE = "openrouterCatalogBaseline";

export function isOpenRouterOptInBaselineSeededSync(): boolean {
  const row = getDbInstance()
    .prepare("SELECT value FROM key_value WHERE namespace = ? AND key = ?")
    .get(OPENROUTER_OPTIN_SEEDED_NAMESPACE, "openrouter");
  return getKeyValue(row).value === "1";
}

/** Built-in / alias models: tool-call + developer-role flags without a full custom row */
const MODEL_COMPAT_NAMESPACE = "modelCompatOverrides";
const MODEL_SEEN_NAMESPACE = "seenDiscoveredModels";

export { MODEL_COMPAT_PROTOCOL_KEYS, type ModelCompatProtocolKey };

export type ModelCompatPerProtocol = {
  normalizeToolCallId?: boolean;
  preserveOpenAIDeveloperRole?: boolean;
  preserveVideoUrl?: boolean;
  /** Merged into upstream HTTP requests for this model (after default auth headers). */
  upstreamHeaders?: Record<string, string>;
};

export type CompatByProtocolMap = Partial<Record<ModelCompatProtocolKey, ModelCompatPerProtocol>>;

export type ModelCompatPerProtocolPatch = {
  normalizeToolCallId?: boolean | null;
  preserveOpenAIDeveloperRole?: boolean | null;
  preserveVideoUrl?: boolean | null;
  upstreamHeaders?: Record<string, string> | null;
};

export type CompatByProtocolPatchMap = Partial<
  Record<ModelCompatProtocolKey, ModelCompatPerProtocolPatch | null>
>;

export function isCompatProtocolKey(p: string): p is ModelCompatProtocolKey {
  return (MODEL_COMPAT_PROTOCOL_KEYS as readonly string[]).includes(p);
}

const UPSTREAM_HEADERS_MAX = 16;
const UPSTREAM_HEADER_NAME_MAX = 128;
const UPSTREAM_HEADER_VALUE_MAX = 4096;

function isValidUpstreamHeaderName(k: string): boolean {
  if (!k || k.length > UPSTREAM_HEADER_NAME_MAX) return false;
  if (isForbiddenUpstreamHeaderName(k)) return false;
  if (/[\r\n\0]/.test(k)) return false;
  if (/\s/.test(k)) return false;
  if (k.includes(":")) return false;
  return true;
}

/** Sanitize user-provided upstream header map (used when persisting and when reading for requests). */
export function sanitizeUpstreamHeadersMap(
  raw: Record<string, unknown> | null | undefined
): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw || typeof raw !== "object") return out;
  for (const [k0, v0] of Object.entries(raw)) {
    const k = String(k0).trim();
    if (!k || !isValidUpstreamHeaderName(k)) {
      continue;
    }
    const v =
      typeof v0 === "string"
        ? v0.trim().slice(0, UPSTREAM_HEADER_VALUE_MAX)
        : String(v0 ?? "")
            .trim()
            .slice(0, UPSTREAM_HEADER_VALUE_MAX);
    if (v.includes("\r") || v.includes("\n")) continue;
    out[k] = v;
    if (Object.keys(out).length >= UPSTREAM_HEADERS_MAX) break;
  }
  return out;
}

export function deepMergeCompatByProtocol(
  prev: CompatByProtocolMap | undefined,
  patch: CompatByProtocolPatchMap
): CompatByProtocolMap {
  const out: CompatByProtocolMap = { ...(prev || {}) };
  for (const key of Object.keys(patch) as ModelCompatProtocolKey[]) {
    if (!isCompatProtocolKey(key)) continue;
    const deltas = patch[key];
    if (deltas === null) {
      delete out[key];
      continue;
    }
    if (!deltas || typeof deltas !== "object") continue;
    const hasDelta =
      Object.prototype.hasOwnProperty.call(deltas, "normalizeToolCallId") ||
      Object.prototype.hasOwnProperty.call(deltas, "preserveOpenAIDeveloperRole") ||
      Object.prototype.hasOwnProperty.call(deltas, "preserveVideoUrl") ||
      Object.prototype.hasOwnProperty.call(deltas, "upstreamHeaders");
    if (!hasDelta) continue;
    const cur: ModelCompatPerProtocol = { ...(out[key] || {}) };
    if ("normalizeToolCallId" in deltas) {
      if (deltas.normalizeToolCallId === undefined) {
        /* skip */
      } else if (deltas.normalizeToolCallId === null) delete cur.normalizeToolCallId;
      else cur.normalizeToolCallId = Boolean(deltas.normalizeToolCallId);
    }
    if ("preserveOpenAIDeveloperRole" in deltas) {
      if (deltas.preserveOpenAIDeveloperRole === undefined) {
        /* skip */
      } else if (deltas.preserveOpenAIDeveloperRole === null)
        delete cur.preserveOpenAIDeveloperRole;
      else cur.preserveOpenAIDeveloperRole = Boolean(deltas.preserveOpenAIDeveloperRole);
    }
    if ("preserveVideoUrl" in deltas) {
      if (deltas.preserveVideoUrl === undefined) {
        /* skip */
      } else if (deltas.preserveVideoUrl === null) delete cur.preserveVideoUrl;
      else cur.preserveVideoUrl = Boolean(deltas.preserveVideoUrl);
    }
    if ("upstreamHeaders" in deltas) {
      const uh = deltas.upstreamHeaders;
      if (uh === undefined) {
        /* skip */
      } else if (uh === null) {
        delete cur.upstreamHeaders;
      } else {
        const s = sanitizeUpstreamHeadersMap(uh as Record<string, unknown>);
        if (Object.keys(s).length === 0) delete cur.upstreamHeaders;
        else cur.upstreamHeaders = s;
      }
    }
    if (Object.keys(cur).length === 0) delete out[key];
    else out[key] = cur;
  }
  return out;
}

export type ModelCompatOverride = {
  id: string;
  normalizeToolCallId?: boolean;
  preserveOpenAIDeveloperRole?: boolean;
  preserveVideoUrl?: boolean;
  compatByProtocol?: CompatByProtocolMap;
  upstreamHeaders?: Record<string, string>;
  isHidden?: boolean;
  /** `isHidden: true` written by the provider default-hidden setting (exact-match only). */
  defaultHidden?: boolean;
  apiFormat?: string;
  targetFormat?: string;
  supportsVision?: boolean;
};

export function readCompatList(providerId: string): ModelCompatOverride[] {
  const db = getDbInstance();
  const row = db
    .prepare("SELECT value FROM key_value WHERE namespace = ? AND key = ?")
    .get(MODEL_COMPAT_NAMESPACE, providerId);
  const value = getKeyValue(row).value;
  if (!value) return [];
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((raw): ModelCompatOverride[] => {
      if (!raw || typeof raw !== "object") return [];
      // Old releases persisted an `isDeleted` tombstone alongside `isHidden`.
      // Ignore that retired state while preserving the visibility choice.
      const entry = { ...(raw as Record<string, unknown>) };
      delete entry.isDeleted;
      return typeof entry.id === "string" ? [entry as ModelCompatOverride] : [];
    });
  } catch {
    return [];
  }
}

export function writeCompatList(providerId: string, list: ModelCompatOverride[]) {
  const db = getDbInstance();
  if (list.length === 0) {
    db.prepare("DELETE FROM key_value WHERE namespace = ? AND key = ?").run(
      MODEL_COMPAT_NAMESPACE,
      providerId
    );
  } else {
    db.prepare("INSERT OR REPLACE INTO key_value (namespace, key, value) VALUES (?, ?, ?)").run(
      MODEL_COMPAT_NAMESPACE,
      providerId,
      JSON.stringify(list)
    );
  }
  finishModelCatalogWriteWithBackup();
}

export function getModelCompatOverrides(providerId: string): ModelCompatOverride[] {
  return readCompatList(providerId);
}

export type ModelCompatPatch = {
  normalizeToolCallId?: boolean;
  preserveOpenAIDeveloperRole?: boolean | null;
  preserveVideoUrl?: boolean | null;
  compatByProtocol?: CompatByProtocolPatchMap | null;
  /** Replace top-level extra headers for override-only rows; omit to leave unchanged. */
  upstreamHeaders?: Record<string, string> | null;
  isHidden?: boolean | null;
  apiFormat?: string | null;
  targetFormat?: string | null;
  supportsVision?: boolean | null;
};

export function compatByProtocolHasEntries(map: CompatByProtocolMap | undefined): boolean {
  if (!map || typeof map !== "object") return false;
  return Object.keys(map).some((k) => {
    const v = map[k as ModelCompatProtocolKey];
    return v && typeof v === "object" && Object.keys(v).length > 0;
  });
}

export function applyCompatPatchToList(
  list: ModelCompatOverride[],
  modelId: string,
  patch: ModelCompatPatch
): ModelCompatOverride[] {
  const idx = list.findIndex((e) => e.id === modelId);
  const prev = idx >= 0 ? { ...list[idx] } : { id: modelId };
  const next: ModelCompatOverride = { ...prev, id: modelId };
  if ("normalizeToolCallId" in patch) {
    if (patch.normalizeToolCallId) next.normalizeToolCallId = true;
    else delete next.normalizeToolCallId;
  }
  if ("preserveOpenAIDeveloperRole" in patch) {
    if (patch.preserveOpenAIDeveloperRole === null) {
      delete next.preserveOpenAIDeveloperRole; // unset: revert to default (undefined at read time)
    } else {
      next.preserveOpenAIDeveloperRole = Boolean(patch.preserveOpenAIDeveloperRole);
    }
  }
  if ("preserveVideoUrl" in patch) {
    if (patch.preserveVideoUrl === null) {
      delete next.preserveVideoUrl;
    } else {
      next.preserveVideoUrl = Boolean(patch.preserveVideoUrl);
    }
  }
  if ("compatByProtocol" in patch) {
    if (patch.compatByProtocol === null) {
      delete next.compatByProtocol;
    } else if (patch.compatByProtocol && Object.keys(patch.compatByProtocol).length > 0) {
      const merged = deepMergeCompatByProtocol(next.compatByProtocol, patch.compatByProtocol);
      if (compatByProtocolHasEntries(merged)) next.compatByProtocol = merged;
      else delete next.compatByProtocol;
    }
  }
  if ("upstreamHeaders" in patch) {
    if (patch.upstreamHeaders === null) {
      delete next.upstreamHeaders;
    } else if (patch.upstreamHeaders && typeof patch.upstreamHeaders === "object") {
      const s = sanitizeUpstreamHeadersMap(patch.upstreamHeaders as Record<string, unknown>);
      if (Object.keys(s).length === 0) delete next.upstreamHeaders;
      else next.upstreamHeaders = s;
    }
  }
  const filtered = list.filter((e) => e.id !== modelId);
  const hasPreserveFlag = Object.prototype.hasOwnProperty.call(next, "preserveOpenAIDeveloperRole");
  const hasVideoUrlFlag = Object.prototype.hasOwnProperty.call(next, "preserveVideoUrl");
  const hasTopUpstream = next.upstreamHeaders && Object.keys(next.upstreamHeaders).length > 0;
  if ("isHidden" in patch) {
    // An operator toggle promotes a discovery default to an explicit choice.
    delete next.defaultHidden;
    if (patch.isHidden === null) {
      delete next.isHidden;
    } else {
      next.isHidden = Boolean(patch.isHidden);
    }
  }
  if ("apiFormat" in patch) {
    if (!patch.apiFormat) {
      delete next.apiFormat;
    } else {
      next.apiFormat = patch.apiFormat;
    }
  }
  if ("targetFormat" in patch) {
    if (!patch.targetFormat) {
      delete next.targetFormat;
    } else {
      next.targetFormat = patch.targetFormat;
    }
  }
  if ("supportsVision" in patch) {
    if (patch.supportsVision === null) {
      delete next.supportsVision;
    } else {
      next.supportsVision = Boolean(patch.supportsVision);
    }
  }
  const hasHiddenFlag = Object.prototype.hasOwnProperty.call(next, "isHidden");
  const hasApiFormat = Object.prototype.hasOwnProperty.call(next, "apiFormat");
  const hasTargetFormat = Object.prototype.hasOwnProperty.call(next, "targetFormat");
  const hasVisionFlag = Object.prototype.hasOwnProperty.call(next, "supportsVision");
  if (
    next.normalizeToolCallId ||
    hasPreserveFlag ||
    hasVideoUrlFlag ||
    hasHiddenFlag ||
    hasApiFormat ||
    hasTargetFormat ||
    hasVisionFlag ||
    compatByProtocolHasEntries(next.compatByProtocol) ||
    hasTopUpstream
  ) {
    filtered.push(next);
  }
  return filtered;
}

export function mergeModelCompatOverride(
  providerId: string,
  modelId: string,
  patch: ModelCompatPatch
) {
  const filtered = applyCompatPatchToList(readCompatList(providerId), modelId, patch);
  writeCompatList(providerId, filtered);
}

export type CustomModelEntry = Record<string, unknown> & { id: string };

function explicitVisibilityIds(entries: readonly ModelCompatOverride[]): string[] {
  return entries.flatMap((entry) => (typeof entry.isHidden === "boolean" ? [entry.id] : []));
}

export function readCustomModelEntries(providerId: string): CustomModelEntry[] {
  const row = getDbInstance()
    .prepare("SELECT value FROM key_value WHERE namespace = 'customModels' AND key = ?")
    .get(providerId);
  const value = getKeyValue(row).value;
  if (!value) return [];
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (entry): entry is CustomModelEntry =>
        !!entry && typeof entry === "object" && typeof (entry as { id?: unknown }).id === "string"
    );
  } catch {
    return [];
  }
}

export function writeKeyValueList(namespace: string, key: string, list: readonly unknown[]) {
  const db = getDbInstance();
  if (list.length === 0) {
    db.prepare("DELETE FROM key_value WHERE namespace = ? AND key = ?").run(namespace, key);
  } else {
    db.prepare("INSERT OR REPLACE INTO key_value (namespace, key, value) VALUES (?, ?, ?)").run(
      namespace,
      key,
      JSON.stringify(list)
    );
  }
}

type CompatibleNodeRow = { id?: unknown; type?: unknown; prefix?: unknown };

/**
 * Resolve compatible-node public prefixes owned by any id in `providerKeys`,
 * applying the exact same deterministic winner rules as `providerNodePrefixes.ts`
 * (first `openai-compatible` node by id order, else first `anthropic-compatible`,
 * excluding reserved prefixes unless in `LEGACY_COMPATIBLE_NODE_PREFIXES`).
 * Never used as DB storage keys — only for recognizing alias targets like `corp-llm/model`.
 */
export function getOwnedCompatibleNodePrefixesSync(providerKeys: readonly string[]): string[] {
  const keySet = new Set(providerKeys.filter((k) => typeof k === "string" && k.length > 0));
  if (keySet.size === 0) return [];

  let rows: CompatibleNodeRow[];
  try {
    rows = getDbInstance()
      .prepare("SELECT id, type, prefix FROM provider_nodes ORDER BY id ASC")
      .all() as CompatibleNodeRow[];
  } catch {
    return [];
  }

  const byPrefix = new Map<string, Array<{ id: string; type: string }>>();
  for (const row of rows) {
    const id = typeof row.id === "string" ? row.id : "";
    const type = typeof row.type === "string" ? row.type : "";
    const prefix = typeof row.prefix === "string" ? row.prefix.trim() : "";
    if (!id || !prefix) continue;
    if (type !== "openai-compatible" && type !== "anthropic-compatible") continue;
    const list = byPrefix.get(prefix);
    if (list) list.push({ id, type });
    else byPrefix.set(prefix, [{ id, type }]);
  }

  const owned: string[] = [];
  for (const [prefix, nodes] of byPrefix) {
    if (isReservedProviderPrefix(prefix) && !isLegacyCompatibleNodePrefix(prefix)) continue;
    const winner =
      nodes.find((n) => n.type === "openai-compatible") ??
      nodes.find((n) => n.type === "anthropic-compatible");
    if (winner && keySet.has(winner.id)) {
      owned.push(prefix);
    }
  }
  return owned;
}

function extractIdsFromJsonArray(value: string): string[] {
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((entry) => {
      const id = entry && typeof entry === "object" ? (entry as { id?: unknown }).id : undefined;
      return typeof id === "string" && id.length > 0 ? [id] : [];
    });
  } catch {
    return [];
  }
}

export function readSyncedModelIdsForKey(providerKey: string): string[] {
  const rows = getDbInstance()
    .prepare("SELECT value FROM key_value WHERE namespace = 'syncedAvailableModels' AND key LIKE ?")
    .all(`${providerKey}:%`);
  return rows.flatMap((row) => {
    const value = getKeyValue(row).value;
    return value ? extractIdsFromJsonArray(value) : [];
  });
}

export function readSeenModelIdsForKey(key: string): string[] {
  const row = getDbInstance()
    .prepare("SELECT value FROM key_value WHERE namespace = ? AND key = ?")
    .get(MODEL_SEEN_NAMESPACE, key);
  const value = getKeyValue(row).value;
  if (!value) return [];
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((id): id is string => typeof id === "string" && id.length > 0);
  } catch {
    return [];
  }
}

export function recordSeenModelIdsInTx(
  canonicalId: string,
  providerKeys: readonly string[],
  ids: Iterable<string>
): boolean {
  if (!canonicalId) return false;
  const existingSet = new Set(readSeenModelIdsForKey(canonicalId));
  const merged = new Set(existingSet);
  for (const key of providerKeys) {
    if (key !== canonicalId) {
      for (const id of readSeenModelIdsForKey(key)) merged.add(id);
    }
    for (const id of readSyncedModelIdsForKey(key)) merged.add(id);
    for (const entry of readCustomModelEntries(key)) merged.add(entry.id);
  }
  for (const id of ids) {
    if (typeof id === "string" && id.length > 0) merged.add(id);
  }
  if (merged.size === existingSet.size) return false;
  getDbInstance()
    .prepare(
      "INSERT OR REPLACE INTO key_value (namespace, key, value) VALUES ('seenDiscoveredModels', ?, ?)"
    )
    .run(canonicalId, JSON.stringify([...merged]));
  return true;
}

export function recordSeenModelIdsSync(
  canonicalId: string,
  providerKeys: readonly string[],
  ids: Iterable<string>
): boolean {
  let changed = false;
  getDbInstance().transaction(() => {
    changed = recordSeenModelIdsInTx(canonicalId, providerKeys, ids);
  })();
  return changed;
}

export function clearSeenModelIdsAcrossKeysInTx(keys: readonly string[]): void {
  const db = getDbInstance();
  for (const key of new Set(keys.filter(Boolean))) {
    db.prepare("DELETE FROM key_value WHERE namespace = ? AND key = ?").run(
      MODEL_SEEN_NAMESPACE,
      key
    );
  }
}

export function collectKnownCustomLowerIdsSync(providerKeys: readonly string[]): Set<string> {
  const knownLower = new Set<string>();
  for (const key of providerKeys) {
    for (const entry of readCustomModelEntries(key)) {
      if (entry.defaultHidden !== true) knownLower.add(entry.id.toLowerCase());
    }
  }
  return knownLower;
}

/**
 * Synchronously collect every known model id for `providerKeys` inside an active
 * SQLite transaction: synced rows across all connections, previously seen discovered
 * ids, all custom rows (including manual rows without `isHidden`), explicit compat
 * visibility flags, model aliases owned by `providerKeys` (plus any owned
 * compatible-node public prefix), cached OpenRouter catalog ids, and optional `builtInIds`.
 */
export function collectKnownModelIdsSync({
  providerKeys,
  builtInIds,
}: {
  providerKeys: readonly string[];
  builtInIds?: ReadonlySet<string>;
}): Set<string> {
  const known = new Set<string>(builtInIds ?? []);
  for (const key of providerKeys) {
    for (const id of readSeenModelIdsForKey(key)) known.add(id);
    for (const id of readSyncedModelIdsForKey(key)) known.add(id);
    for (const entry of readCustomModelEntries(key)) known.add(entry.id);
    for (const id of explicitVisibilityIds(readCompatList(key))) known.add(id);
  }
  if (providerKeys.includes("openrouter") && !isOpenRouterOptInBaselineSeededSync()) {
    for (const id of readCachedOpenRouterCatalogModelIdsSync()) known.add(id);
    for (const id of readPendingOpenRouterSeenModelIdsSync()) known.add(id);
  }
  const aliasKeys = Array.from(
    new Set([...providerKeys, ...getOwnedCompatibleNodePrefixesSync(providerKeys)])
  );
  for (const id of collectAliasModelIdsForKeys(readModelAliasesSync(), aliasKeys)) {
    known.add(id);
  }
  return known;
}

/**
 * Mutate `modelCompatOverrides[canonicalId]` directly inside an enclosing SQLite
 * transaction (no nested `db.transaction`, no post-commit backup/invalidation).
 */
export function applyDefaultHiddenCompatOverridesInTx({
  canonicalId,
  providerKeys,
  newIds,
  seenIds,
}: {
  canonicalId: string;
  providerKeys: readonly string[];
  newIds: ReadonlySet<string>;
  seenIds?: Iterable<string>;
}): Set<string> {
  const hidden = new Set<string>();
  if (newIds.size > 0) {
    const nextList = readCompatList(canonicalId);
    const known = new Set<string>();
    const knownCustomLower = new Set<string>();
    for (const key of providerKeys) {
      for (const entry of readCustomModelEntries(key)) {
        known.add(entry.id);
        if (entry.defaultHidden !== true) knownCustomLower.add(entry.id.toLowerCase());
      }
      for (const id of explicitVisibilityIds(readCompatList(key))) known.add(id);
    }
    const indexById = new Map<string, number>();
    nextList.forEach((entry, index) => {
      if (!indexById.has(entry.id)) indexById.set(entry.id, index);
    });

    for (const id of newIds) {
      if (known.has(id) || knownCustomLower.has(id.toLowerCase())) continue;
      const index = indexById.get(id);
      const previous = index === undefined ? {} : nextList[index];
      const next: ModelCompatOverride = { ...previous, id, isHidden: true, defaultHidden: true };
      if (index === undefined) indexById.set(id, nextList.push(next) - 1);
      else nextList[index] = next;
      hidden.add(id);
    }
    if (hidden.size > 0) writeKeyValueList(MODEL_COMPAT_NAMESPACE, canonicalId, nextList);
  }
  if (seenIds !== undefined) recordSeenModelIdsInTx(canonicalId, providerKeys, seenIds);
  return hidden;
}

/**
 * Provider default-hidden batch (src/lib/providerModels/defaultHiddenModels.ts).
 * One synchronous transaction re-reads the latest canonical compat list, every
 * custom row (manual adds without an `isHidden` flag included) and the explicit
 * compat visibility flags under each provider key, then marks each new id with
 * none of those `{ isHidden: true, defaultHidden: true }` (other compat flags
 * kept). `defaultHidden` makes the hide exact-match only (hiddenModelMatch), so
 * it never bleeds onto a known bare/qualified sibling. Concurrent discoveries
 * cannot lose each other's flags. Returns the ids hidden.
 */
export function applyDefaultHiddenCompatOverridesSync({
  canonicalId,
  providerKeys,
  newIds,
  seenIds,
}: {
  canonicalId: string;
  providerKeys: readonly string[];
  newIds: ReadonlySet<string>;
  seenIds?: Iterable<string>;
}): Set<string> {
  const db = getDbInstance();
  let hidden = new Set<string>();
  db.transaction(() => {
    hidden = applyDefaultHiddenCompatOverridesInTx({ canonicalId, providerKeys, newIds, seenIds });
  })();
  if (hidden.size > 0) finishModelCatalogWriteWithBackup();
  return hidden;
}

function getCompatPatchFromRemovedCustomModel(
  model: Record<string, unknown>
): ModelCompatPatch | null {
  const patch: ModelCompatPatch = {};
  if (typeof model.normalizeToolCallId === "boolean") {
    patch.normalizeToolCallId = model.normalizeToolCallId;
  }
  if (typeof model.preserveOpenAIDeveloperRole === "boolean") {
    patch.preserveOpenAIDeveloperRole = model.preserveOpenAIDeveloperRole;
  }
  // A discovery default (`defaultHidden`) already lives in the compat list; copying it
  // as a plain `isHidden` would promote it to an explicit, slug-bridging operator hide.
  if (typeof model.isHidden === "boolean" && model.defaultHidden !== true) {
    patch.isHidden = model.isHidden;
  }
  if (model.compatByProtocol && typeof model.compatByProtocol === "object") {
    patch.compatByProtocol = model.compatByProtocol as ModelCompatPatch["compatByProtocol"];
  }
  if (model.upstreamHeaders && typeof model.upstreamHeaders === "object") {
    patch.upstreamHeaders = model.upstreamHeaders as Record<string, string>;
  }
  return Object.keys(patch).length > 0 ? patch : null;
}

/**
 * Preserve compat flags from removed imported custom rows inside an active SQLite
 * transaction without promoting `defaultHidden: true` to an explicit operator hide.
 */
export function preserveRemovedCustomModelCompatInTx(
  providerId: string,
  removedModels: readonly Record<string, unknown>[]
): boolean {
  const canonicalId = resolveProviderId(providerId);
  const storageKeys = getProviderStorageKeys(providerId);
  const listsByKey = new Map<string, ModelCompatOverride[]>();
  const getList = (key: string) => {
    let list = listsByKey.get(key);
    if (!list) {
      list = readCompatList(key);
      listsByKey.set(key, list);
    }
    return list;
  };
  const dirtyKeys = new Set<string>();

  for (const model of removedModels) {
    const id = typeof model.id === "string" ? model.id.trim() : "";
    if (!id) continue;
    const patch = getCompatPatchFromRemovedCustomModel(model);
    if (patch) {
      listsByKey.set(providerId, applyCompatPatchToList(getList(providerId), id, patch));
      dirtyKeys.add(providerId);
    }
    if (model.isHidden === true && model.defaultHidden === true) {
      const hasVisibilityAnywhere = storageKeys.some((key) =>
        getList(key).some((entry) => entry.id === id && typeof entry.isHidden === "boolean")
      );
      if (!hasVisibilityAnywhere) {
        const canonicalList = getList(canonicalId);
        const idx = canonicalList.findIndex((entry) => entry.id === id);
        const nextEntry: ModelCompatOverride = {
          ...(idx >= 0 ? canonicalList[idx] : {}),
          id,
          isHidden: true,
          defaultHidden: true,
        };
        if (idx >= 0) canonicalList[idx] = nextEntry;
        else canonicalList.push(nextEntry);
        dirtyKeys.add(canonicalId);
      }
    }
  }
  for (const key of dirtyKeys) {
    const list = listsByKey.get(key);
    if (list) writeKeyValueList(MODEL_COMPAT_NAMESPACE, key, list);
  }
  return dirtyKeys.size > 0;
}

/** First boolean `isHidden` for `modelId` across `entries`, explicit choices before defaults. */
export function pickVisibility(entries: ReadonlyArray<Record<string, unknown>>) {
  const flagged = entries.filter((entry) => typeof entry.isHidden === "boolean");
  const winner = flagged.find((entry) => entry.defaultHidden !== true) ?? flagged[0];
  return winner
    ? { isHidden: winner.isHidden as boolean, defaultHidden: winner.defaultHidden === true }
    : undefined;
}

/**
 * Single-pass hidden-id index across storage keys (2 * keys.length DB reads total),
 * matching `getModelIsHiddenAcrossKeys(keys, modelId)` precedence:
 *   1. Exact custom-row `isHidden` across any key.
 *   2. Case-insensitive custom-row `isHidden` fallback across any key (#7364).
 *   3. Explicit compat override (`defaultHidden !== true`).
 *   4. Discovery default (`defaultHidden === true`), exact match only.
 */
export function getHiddenModelIdSetAcrossKeysSync(
  keys: readonly string[],
  candidateIds?: readonly string[]
): Set<string> {
  const { customExact, compatExplicit, compatDefault, mergedHiddenSet, resolveHidden } =
    buildHiddenIndexAcrossKeys(keys, readCustomModelEntries, readCompatList);
  const hiddenIds = new Set<string>();
  const idsToCheck: Iterable<string> =
    candidateIds !== undefined
      ? candidateIds
      : new Set<string>([
          ...customExact.keys(),
          ...compatExplicit.keys(),
          ...compatDefault.keys(),
          ...mergedHiddenSet,
        ]);

  for (const id of idsToCheck) {
    if (resolveHidden(id) === true) hiddenIds.add(id);
  }
  return hiddenIds;
}

/**
 * Exact-first, case-insensitive fallback lookup of a custom model row's `isHidden`
 * flag across storage keys. Returns `undefined` when no matching custom row sets `isHidden`.
 */
export function getCaseInsensitiveCustomIsHiddenAcrossKeys(
  keys: readonly string[],
  modelId: string
): boolean | undefined {
  let lowerMatch: boolean | undefined;
  const lower = modelId.toLowerCase();
  for (const key of keys) {
    for (const entry of readCustomModelEntries(key)) {
      if (!Object.prototype.hasOwnProperty.call(entry, "isHidden")) continue;
      if (entry.defaultHidden === true) continue;
      const hidden = Boolean(entry.isHidden);
      if (entry.id === modelId) return hidden;
      if (lowerMatch === undefined && entry.id.toLowerCase() === lower) {
        lowerMatch = hidden;
      }
    }
  }
  return lowerMatch;
}

function findCustomModelEntryForKey(
  providerKey: string,
  modelId: string
): CustomModelEntry | undefined {
  const entries = readCustomModelEntries(providerKey);
  const exact = entries.find((e) => e.id === modelId);
  if (exact) return exact;
  const lower = modelId.toLowerCase();
  return entries.find((e) => e.id.toLowerCase() === lower);
}

type CompatBooleanField =
  "normalizeToolCallId" | "preserveOpenAIDeveloperRole" | "preserveVideoUrl";

function readCompatBooleanFromRecord(
  record: Record<string, unknown> | undefined,
  protocol: ModelCompatProtocolKey | null,
  field: CompatBooleanField
): boolean | undefined {
  if (!record) return undefined;
  if (protocol) {
    const pc = (record.compatByProtocol as CompatByProtocolMap | undefined)?.[protocol];
    if (pc && Object.prototype.hasOwnProperty.call(pc, field)) {
      return Boolean(pc[field]);
    }
  }
  if (Object.prototype.hasOwnProperty.call(record, field)) {
    return Boolean(record[field]);
  }
  return undefined;
}

/**
 * Resolve a boolean model-compat flag across all storage keys for `providerId`
 * (requested key first): custom rows first, falling through to `modelCompatOverrides`
 * when no custom row explicitly sets the flag.
 */
export function resolveModelCompatFlagAcrossKeys(
  providerId: string,
  modelId: string,
  sourceFormat: string | null | undefined,
  field: CompatBooleanField
): boolean | undefined {
  const keys = getProviderStorageKeysRequestedFirst(providerId);
  const protocol = sourceFormat && isCompatProtocolKey(sourceFormat) ? sourceFormat : null;

  for (const key of keys) {
    const value = readCompatBooleanFromRecord(
      findCustomModelEntryForKey(key, modelId),
      protocol,
      field
    );
    if (value !== undefined) return value;
  }
  for (const key of keys) {
    const co = readCompatList(key).find((e) => e.id === modelId);
    const value = readCompatBooleanFromRecord(
      co as Record<string, unknown> | undefined,
      protocol,
      field
    );
    if (value !== undefined) return value;
  }
  return undefined;
}

function readUpstreamHeadersFromRecord(
  record: Record<string, unknown> | undefined,
  protocol: ModelCompatProtocolKey | null
): Record<string, string> | null {
  if (!record) return null;
  const base: Record<string, string> = {};
  const rawTop = record.upstreamHeaders;
  if (rawTop && typeof rawTop === "object" && !Array.isArray(rawTop)) {
    Object.assign(base, sanitizeUpstreamHeadersMap(rawTop as Record<string, unknown>));
  }
  if (protocol) {
    const pc = (record.compatByProtocol as CompatByProtocolMap | undefined)?.[protocol];
    const fromProto = pc?.upstreamHeaders;
    if (fromProto && typeof fromProto === "object" && !Array.isArray(fromProto)) {
      Object.assign(base, sanitizeUpstreamHeadersMap(fromProto as Record<string, unknown>));
    }
  }
  return Object.keys(base).length > 0 ? base : null;
}

/**
 * Resolve sanitized extra upstream HTTP headers across all storage keys for `providerId`
 * (requested key first): custom rows first, falling through to `modelCompatOverrides`
 * when a custom row carries no `upstreamHeaders`.
 */
export function resolveModelUpstreamExtraHeadersAcrossKeys(
  providerId: string,
  modelId: string,
  sourceFormat?: string | null
): Record<string, string> {
  const keys = getProviderStorageKeysRequestedFirst(providerId);
  const protocol = sourceFormat && isCompatProtocolKey(sourceFormat) ? sourceFormat : null;

  for (const key of keys) {
    const headers = readUpstreamHeadersFromRecord(
      findCustomModelEntryForKey(key, modelId),
      protocol
    );
    if (headers) return headers;
  }
  for (const key of keys) {
    const co = readCompatList(key).find((e) => e.id === modelId);
    const headers = readUpstreamHeadersFromRecord(
      co as Record<string, unknown> | undefined,
      protocol
    );
    if (headers) return headers;
  }
  return {};
}

/**
 * Visibility of an imported custom row (POST /api/provider-models, source
 * "imported"), resolved and persisted in ONE synchronous transaction so an
 * operator toggle can never land between the read and the write. Precedence: an
 * explicit custom-row flag under any key, then compat flags (explicit before
 * default). A hidden result is copied onto `customModels[provider]`; with no flag
 * anywhere, `shouldApplyDefaultHidden` default-hides an imported (or missing) row
 * on both the canonical compat entry and the row.
 */
export function resolveAndApplyImportedCustomVisibilitySync({
  provider,
  canonicalId,
  providerKeys,
  modelId,
  shouldApplyDefaultHidden,
}: {
  provider: string;
  canonicalId: string;
  providerKeys: readonly string[];
  modelId: string;
  shouldApplyDefaultHidden: boolean;
}): { isHidden?: boolean; defaultHidden?: boolean; model?: Record<string, unknown> } {
  const db = getDbInstance();
  const keys = [...new Set([provider, ...providerKeys])];
  let result: { isHidden?: boolean; defaultHidden?: boolean; model?: Record<string, unknown> } = {};
  let changed = false;
  db.transaction(() => {
    const rows = readCustomModelEntries(provider);
    const rowIndex = rows.findIndex((entry) => entry.id === modelId);
    const row = rowIndex >= 0 ? rows[rowIndex] : undefined;
    const sameId = (entry: { id: string }) => entry.id === modelId;
    let visibility =
      pickVisibility(keys.flatMap((key) => readCustomModelEntries(key).filter(sameId))) ??
      pickVisibility(keys.flatMap((key) => readCompatList(key).filter(sameId)));

    if (!visibility && shouldApplyDefaultHidden && (!row || row.source === "imported")) {
      visibility = { isHidden: true, defaultHidden: true };
      const compatList = readCompatList(canonicalId);
      const compatIndex = compatList.findIndex(sameId);
      const compatEntry = { ...compatList[compatIndex], id: modelId, ...visibility };
      if (compatIndex >= 0) compatList[compatIndex] = compatEntry;
      else compatList.push(compatEntry);
      writeKeyValueList(MODEL_COMPAT_NAMESPACE, canonicalId, compatList);
      changed = true;
    }
    if (row && visibility?.isHidden && row.isHidden !== true) {
      const nextRow: CustomModelEntry = { ...row, isHidden: true, defaultHidden: true };
      if (!visibility.defaultHidden) delete nextRow.defaultHidden;
      rows[rowIndex] = nextRow;
      writeKeyValueList("customModels", provider, rows);
      changed = true;
    }
    result = { ...visibility, ...(rowIndex >= 0 ? { model: rows[rowIndex] } : {}) };
  })();
  if (changed) finishModelCatalogWriteWithBackup();
  return result;
}

export function removeModelCompatOverride(providerId: string, modelId: string) {
  const list = readCompatList(providerId);
  const filtered = list.filter((e) => e.id !== modelId);
  if (filtered.length === list.length) return;
  writeCompatList(providerId, filtered);
}
