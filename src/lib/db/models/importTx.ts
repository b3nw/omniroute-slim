/**
 * Transactional persistence helpers for custom-model inserts and managed model imports.
 *
 * Extracted from `src/lib/db/models.ts` so heavy single-transaction orchestration
 * stays compact and modular without growing the frozen baseline file.
 */

import { getDbInstance } from "../core";
import { invalidateModelCatalogCache } from "../readCache";
import { clearPendingOpenRouterSeenModelIdsSync } from "@/lib/catalog/openrouterCatalogCacheReader";
import { resolveProviderId } from "@/shared/constants/providers";
import {
  getProviderStorageKeys,
  getProviderStorageKeysRequestedFirst,
} from "@/shared/utils/providerStorageKeys";
import {
  applyCompatPatchToList,
  applyDefaultHiddenCompatOverridesInTx,
  clearSeenModelIdsAcrossKeysInTx,
  collectKnownCustomLowerIdsSync,
  collectKnownModelIdsSync,
  pickVisibility,
  preserveRemovedCustomModelCompatInTx,
  readCompatList,
  readCustomModelEntries,
  recordSeenModelIdsInTx,
  writeKeyValueList,
  type CustomModelEntry,
} from "./compat";
import { finishModelCatalogWriteWithBackup } from "./modelCatalogWriteSignals";
import { syncManagedModelAliasesInTx } from "./aliases";
import { readModelAliasesSync } from "./readModelAliases";
import { getKeyValue } from "./shared";
import {
  finishSyncedAvailableModelsWrite,
  scheduleReconcileAfterSyncWrite,
  writeCanonicalSyncedAvailableModelsSync,
} from "./syncedAvailableModelPersistence";

type JsonRecord = Record<string, unknown>;

const MODEL_COMPAT_NAMESPACE = "modelCompatOverrides";

function findExistingCustomRowAcrossKeys(
  keys: readonly string[],
  modelId: string
): { key: string; rows: CustomModelEntry[]; index: number; row: CustomModelEntry } | null {
  for (const key of keys) {
    const rows = readCustomModelEntries(key);
    const index = rows.findIndex((entry) => entry.id === modelId);
    if (index >= 0) {
      return { key, rows, index, row: rows[index] };
    }
  }
  return null;
}

/**
 * Synchronously insert `newModel` into `customModels[providerId]` only if no
 * storage key of `providerId` already holds `newModel.id`.
 */
export function addCustomModelSync(
  providerId: string,
  newModel: CustomModelEntry
): CustomModelEntry {
  const db = getDbInstance();
  const keys = getProviderStorageKeysRequestedFirst(providerId);
  let result: CustomModelEntry = newModel;
  let changed = false;

  db.transaction(() => {
    const canonicalId = resolveProviderId(providerId);
    const existing = findExistingCustomRowAcrossKeys(keys, newModel.id);
    if (existing) {
      recordSeenModelIdsInTx(canonicalId, keys, [newModel.id]);
      result = existing.row;
      return;
    }
    const rows = readCustomModelEntries(providerId);
    rows.push(newModel);
    writeKeyValueList("customModels", providerId, rows);
    recordSeenModelIdsInTx(canonicalId, keys, [newModel.id]);
    result = newModel;
    changed = true;
  })();

  if (changed) finishModelCatalogWriteWithBackup();
  return result;
}

/**
 * Atomically insert a custom model (checking all storage keys for duplicates)
 * and, when `newModel.source === "imported"`, resolve and persist its visibility
 * / default-hidden compat override in ONE synchronous SQLite transaction.
 *
 * Writes `customModels[providerId]` before reading `modelCompatOverrides` inside
 * the same transaction so same-connection visibility hooks see the pending insert,
 * while SQLite rolls back BOTH namespaces if the compat write fails.
 */
export function addCustomModelWithDefaultHiddenSync({
  providerId,
  canonicalId,
  newModel,
  shouldDefaultHide,
  builtInIds,
}: {
  providerId: string;
  canonicalId: string;
  newModel: CustomModelEntry;
  shouldDefaultHide: boolean;
  builtInIds?: ReadonlySet<string>;
}): CustomModelEntry {
  const db = getDbInstance();
  const keys = getProviderStorageKeysRequestedFirst(providerId);
  const modelId = newModel.id;
  const isImported = newModel.source === "imported";
  let result: CustomModelEntry = newModel;
  let changed = false;

  db.transaction(() => {
    const existing = findExistingCustomRowAcrossKeys(keys, modelId);
    const sameId = (entry: { id: string }) => entry.id === modelId;

    if (existing) {
      recordSeenModelIdsInTx(canonicalId, keys, [modelId]);
      if (!isImported || existing.row.source !== "imported") {
        result = existing.row;
        return;
      }
      const visibility =
        pickVisibility(keys.flatMap((key) => readCustomModelEntries(key).filter(sameId))) ??
        pickVisibility(keys.flatMap((key) => readCompatList(key).filter(sameId)));
      if (visibility?.isHidden && existing.row.isHidden !== true) {
        const nextRow: CustomModelEntry = {
          ...existing.row,
          isHidden: true,
          ...(visibility.defaultHidden ? { defaultHidden: true } : {}),
        };
        if (!visibility.defaultHidden) delete nextRow.defaultHidden;
        existing.rows[existing.index] = nextRow;
        writeKeyValueList("customModels", existing.key, existing.rows);
        result = nextRow;
        changed = true;
      } else {
        result = existing.row;
      }
      return;
    }

    // Capture the provider-wide known baseline BEFORE inserting the new row.
    const knownIds =
      isImported && shouldDefaultHide
        ? collectKnownModelIdsSync({ providerKeys: keys, builtInIds })
        : null;
    const knownCustomLower =
      isImported && shouldDefaultHide ? collectKnownCustomLowerIdsSync(keys) : null;

    const rows = readCustomModelEntries(providerId);
    const insertIndex = rows.push({ ...newModel }) - 1;
    writeKeyValueList("customModels", providerId, rows);
    recordSeenModelIdsInTx(canonicalId, keys, [modelId]);
    changed = true;

    if (!isImported) {
      result = rows[insertIndex];
      return;
    }

    let visibility =
      pickVisibility(keys.flatMap((key) => readCustomModelEntries(key).filter(sameId))) ??
      pickVisibility(keys.flatMap((key) => readCompatList(key).filter(sameId)));

    if (
      !visibility &&
      shouldDefaultHide &&
      !knownIds?.has(modelId) &&
      !knownCustomLower?.has(modelId.toLowerCase()) &&
      !builtInIds?.has(modelId)
    ) {
      visibility = { isHidden: true, defaultHidden: true };
      const compatList = readCompatList(canonicalId);
      const compatIndex = compatList.findIndex(sameId);
      const compatEntry = { ...compatList[compatIndex], id: modelId, ...visibility };
      if (compatIndex >= 0) compatList[compatIndex] = compatEntry;
      else compatList.push(compatEntry);
      writeKeyValueList(MODEL_COMPAT_NAMESPACE, canonicalId, compatList);
    }

    if (visibility?.isHidden) {
      const nextRow: CustomModelEntry = {
        ...rows[insertIndex],
        isHidden: true,
        ...(visibility.defaultHidden ? { defaultHidden: true } : {}),
      };
      if (!visibility.defaultHidden) delete nextRow.defaultHidden;
      rows[insertIndex] = nextRow;
      writeKeyValueList("customModels", providerId, rows);
    }

    result = rows[insertIndex];
  })();

  if (changed) finishModelCatalogWriteWithBackup();
  return result;
}

/**
 * Partition live `customModels[providerId]` inside an enclosing SQLite transaction:
 * retain manual rows, remove legacy imported/auto-sync rows, and preserve non-default
 * compat flags on removed rows.
 */
export function pruneImportedCustomModelsInTx(providerId: string): {
  previousModels: JsonRecord[];
  persistedModels: JsonRecord[];
  removedModels: JsonRecord[];
  compatChanged: boolean;
} {
  const db = getDbInstance();
  const row = db
    .prepare("SELECT value FROM key_value WHERE namespace = 'customModels' AND key = ?")
    .get(providerId);
  const value = getKeyValue(row).value;
  if (!value) {
    return { previousModels: [], persistedModels: [], removedModels: [], compatChanged: false };
  }
  const parsed: unknown = JSON.parse(value);
  if (!Array.isArray(parsed)) {
    return { previousModels: [], persistedModels: [], removedModels: [], compatChanged: false };
  }

  const previousModels = parsed as JsonRecord[];
  const retained: JsonRecord[] = [];
  const removedModels: JsonRecord[] = [];
  for (const model of previousModels) {
    const id = typeof model?.id === "string" ? model.id.trim() : "";
    if (!id) continue;
    const source = typeof model?.source === "string" ? model.source.trim().toLowerCase() : "manual";
    if (source === "imported" || source === "api-sync" || source === "auto-sync") {
      removedModels.push(model);
    } else {
      retained.push(model);
    }
  }

  if (removedModels.length === 0) {
    return {
      previousModels,
      persistedModels: retained,
      removedModels,
      compatChanged: false,
    };
  }

  if (retained.length === 0) {
    db.prepare("DELETE FROM key_value WHERE namespace = 'customModels' AND key = ?").run(
      providerId
    );
  } else {
    db.prepare("UPDATE key_value SET value = ? WHERE namespace = 'customModels' AND key = ?").run(
      JSON.stringify(retained),
      providerId
    );
  }
  const compatChanged = preserveRemovedCustomModelCompatInTx(providerId, removedModels);
  return { previousModels, persistedModels: retained, removedModels, compatChanged };
}

/**
 * Remove provider-level models created by discovery/import while preserving
 * manual models and compat visibility (both explicit hides and discovery
 * `defaultHidden` provenance) in one synchronous SQLite transaction.
 */
export function deleteImportedCustomModelsSync(providerId: string): string[] {
  const db = getDbInstance();
  let removedModels: JsonRecord[] = [];
  let compatChanged = false;

  db.transaction(() => {
    const pruned = pruneImportedCustomModelsInTx(providerId);
    removedModels = pruned.removedModels;
    compatChanged = pruned.compatChanged;
  })();

  if (removedModels.length > 0 || compatChanged) {
    finishModelCatalogWriteWithBackup();
  }
  return removedModels.flatMap((model) =>
    typeof model.id === "string" && model.id ? [model.id] : []
  );
}

/**
 * Delete stale `syncedAvailableModels` connection keys for `providerId` inside
 * an active SQLite transaction (caller handles post-commit invalidation/backup).
 */
export function pruneStaleSyncedAvailableModelsInTx(
  providerId: string,
  allowedConnectionIds: readonly string[]
): number {
  const db = getDbInstance();
  const keyPrefix = `${providerId}:`;
  if (allowedConnectionIds.length === 0) {
    const result = db
      .prepare(
        "DELETE FROM key_value WHERE namespace = 'syncedAvailableModels' AND substr(key, 1, ?) = ?"
      )
      .run(keyPrefix.length, keyPrefix);
    return Number(result.changes || 0);
  }
  const placeholders = allowedConnectionIds.map(() => "?").join(",");
  const allowedKeys = allowedConnectionIds.map((id) => `${providerId}:${id}`);
  const result = db
    .prepare(
      `DELETE FROM key_value WHERE namespace = 'syncedAvailableModels' AND key LIKE ? AND key NOT IN (${placeholders})`
    )
    .run(`${keyPrefix}%`, ...allowedKeys);
  return Number(result.changes || 0);
}

/**
 * Single atomic transaction for `importManagedModels`:
 *   1. Captures the provider-wide known baseline BEFORE pruning legacy imported custom rows.
 *   2. Prunes legacy imported custom rows while preserving manual rows and non-default compat.
 *   3. Persists connection-scoped `syncedAvailableModels` (when `shouldPersistSynced`).
 *   4. Prunes stale inactive connection caches for `providerId`.
 *   5. Marks genuinely new discovered ids `{ isHidden: true, defaultHidden: true }`.
 *   6. Reads the post-prune unioned `syncedAvailableModels` for `providerId`.
 */
export type ManagedImportAliasSyncConfig = {
  storagePrefix: string;
  displayPrefix: string;
  storageKeys: readonly string[];
  pruneMissing: boolean;
  useSyncedUnionForTargets: boolean;
};

export function persistManagedModelImportSync<T extends { id: string }>({
  providerId,
  connectionId,
  canonicalId,
  providerKeys,
  normalizedModels,
  normalizeModels,
  readSyncedModelsSync,
  shouldPersistSynced,
  shouldDefaultHide,
  builtInIds,
  allowedConnectionIds,
  previousKnownIdsOverride,
  managedAliasSync,
}: {
  providerId: string;
  connectionId: string;
  canonicalId: string;
  providerKeys: readonly string[];
  normalizedModels: T[];
  normalizeModels: (raw: unknown) => T[];
  readSyncedModelsSync: (providerId: string) => T[];
  shouldPersistSynced: boolean;
  shouldDefaultHide: boolean;
  builtInIds?: ReadonlySet<string>;
  allowedConnectionIds: readonly string[];
  previousKnownIdsOverride?: ReadonlySet<string>;
  managedAliasSync?: ManagedImportAliasSyncConfig;
}): {
  previousModels: JsonRecord[];
  persistedModels: JsonRecord[];
  removedModels: JsonRecord[];
  syncedAvailableModels: T[] | null;
  hiddenIds: Set<string>;
  syncedChanged: boolean;
  stalePrunedCount: number;
  syncedAliases: number;
} {
  const db = getDbInstance();
  const key = `${providerId}:${connectionId}`;
  let previousModels: JsonRecord[] = [];
  let persistedModels: JsonRecord[] = [];
  let removedModels: JsonRecord[] = [];
  let compatChanged = false;
  let syncedChanged = false;
  let stalePrunedCount = 0;
  let hiddenIds = new Set<string>();
  let syncedAvailableModels: T[] | null = null;
  let syncedAliases = 0;
  let aliasesMutated = false;

  db.transaction(() => {
    let knownIds: Set<string> | null = null;
    let knownCustomLower: Set<string> | null = null;
    if (shouldPersistSynced && shouldDefaultHide && normalizedModels.length > 0) {
      const liveKnown = collectKnownModelIdsSync({ providerKeys, builtInIds });
      knownIds = previousKnownIdsOverride
        ? new Set<string>([...previousKnownIdsOverride, ...liveKnown])
        : liveKnown;
      knownCustomLower = collectKnownCustomLowerIdsSync(providerKeys);
    }

    recordSeenModelIdsInTx(
      canonicalId,
      providerKeys,
      normalizedModels.map((model) => model.id)
    );

    const pruned = pruneImportedCustomModelsInTx(providerId);
    previousModels = pruned.previousModels;
    persistedModels = pruned.persistedModels;
    removedModels = pruned.removedModels;
    compatChanged = pruned.compatChanged;

    if (shouldPersistSynced) {
      syncedChanged = writeCanonicalSyncedAvailableModelsSync(
        key,
        normalizedModels,
        normalizeModels
      );
    }

    stalePrunedCount = pruneStaleSyncedAvailableModelsInTx(providerId, allowedConnectionIds);

    if (shouldPersistSynced && shouldDefaultHide && normalizedModels.length > 0 && knownIds) {
      const newIds = new Set<string>();
      for (const model of normalizedModels) {
        if (
          model.id &&
          !knownIds.has(model.id) &&
          !knownCustomLower?.has(model.id.toLowerCase()) &&
          !builtInIds?.has(model.id)
        ) {
          newIds.add(model.id);
        }
      }
      if (newIds.size > 0) {
        hiddenIds = applyDefaultHiddenCompatOverridesInTx({ canonicalId, providerKeys, newIds });
      }
    }

    if (shouldPersistSynced) {
      syncedAvailableModels = readSyncedModelsSync(providerId);
    }

    if (managedAliasSync) {
      const sourceList = managedAliasSync.useSyncedUnionForTargets
        ? (syncedAvailableModels ?? readSyncedModelsSync(providerId))
        : normalizedModels;
      const targetModelIds = Array.from(
        new Set(
          sourceList
            .map((model) => (typeof model.id === "string" ? model.id.trim() : ""))
            .filter(Boolean)
        )
      );
      const preservedModelIds = managedAliasSync.useSyncedUnionForTargets
        ? Array.from(
            new Set(
              managedAliasSync.storageKeys.flatMap((storageKey) =>
                readCustomModelEntries(storageKey)
                  .map((entry) => entry.id.trim())
                  .filter(Boolean)
              )
            )
          )
        : undefined;
      const aliasResult = syncManagedModelAliasesInTx({
        storagePrefix: managedAliasSync.storagePrefix,
        displayPrefix: managedAliasSync.displayPrefix,
        storageKeys: managedAliasSync.storageKeys,
        targetModelIds,
        preservedModelIds,
        pruneMissing: managedAliasSync.pruneMissing,
      });
      syncedAliases = aliasResult.assignedAliases.length;
      aliasesMutated = aliasResult.mutated;
    }
  })();

  if (syncedChanged || stalePrunedCount > 0) {
    finishSyncedAvailableModelsWrite();
    scheduleReconcileAfterSyncWrite();
  } else if (removedModels.length > 0 || compatChanged || hiddenIds.size > 0 || aliasesMutated) {
    finishModelCatalogWriteWithBackup();
  }

  return {
    previousModels,
    persistedModels,
    removedModels,
    syncedAvailableModels,
    hiddenIds,
    syncedChanged,
    stalePrunedCount,
    syncedAliases,
  };
}

/**
 * Atomically persist an explicit visibility decision (`isHidden`) across every
 * storage key of `providerId` (canonical / alias / raw), updating every matching
 * `customModels` row and `modelCompatOverrides` entry (clearing `defaultHidden`),
 * or creating a compat entry on `providerId` if none existed.
 */
export function setModelIsHiddenAcrossKeysSync(
  providerId: string,
  modelId: string,
  isHidden: boolean
): void {
  const db = getDbInstance();
  const keys = getProviderStorageKeys(providerId);
  const patch = { isHidden };

  db.transaction(() => {
    let touched = false;
    for (const key of keys) {
      const customRows = readCustomModelEntries(key);
      let customChanged = false;
      for (let i = 0; i < customRows.length; i += 1) {
        if (customRows[i].id !== modelId) continue;
        const nextRow: CustomModelEntry = { ...customRows[i], isHidden };
        delete nextRow.defaultHidden;
        customRows[i] = nextRow;
        customChanged = true;
      }
      if (customChanged) {
        writeKeyValueList("customModels", key, customRows);
        touched = true;
      }

      const compatList = readCompatList(key);
      if (compatList.some((entry) => entry.id === modelId)) {
        writeKeyValueList(
          MODEL_COMPAT_NAMESPACE,
          key,
          applyCompatPatchToList(compatList, modelId, patch)
        );
        touched = true;
      }
    }

    if (!touched) {
      const compatList = readCompatList(providerId);
      writeKeyValueList(
        MODEL_COMPAT_NAMESPACE,
        providerId,
        applyCompatPatchToList(compatList, modelId, patch)
      );
    }
  })();

  finishModelCatalogWriteWithBackup();
}

/**
 * Atomically clear `seenDiscoveredModels`, `customModels`, `syncedAvailableModels`,
 * and managed `modelAliases` for a provider across all storage keys in ONE SQLite
 * transaction so an overlapping discovery can never re-seed seen history from
 * not-yet-deleted rows.
 */
export function clearAllProviderModelsAcrossKeysSync(
  keys: readonly string[],
  storagePrefixes: readonly string[] = []
): {
  cleared: true;
  syncedAvailableModelListsRemoved: number;
  aliasChanges: { removed: string[]; assigned: [] };
} {
  const db = getDbInstance();
  const uniqueKeys = [...new Set(keys.filter(Boolean))];
  const uniquePrefixes = [...new Set(storagePrefixes.filter(Boolean))];
  let customRowsRemoved = 0;
  let syncedAvailableModelListsRemoved = 0;
  const removedAliases: string[] = [];

  db.transaction(() => {
    clearSeenModelIdsAcrossKeysInTx(uniqueKeys);

    const deleteCustomStmt = db.prepare(
      "DELETE FROM key_value WHERE namespace = 'customModels' AND key = ?"
    );
    const deleteSyncedStmt = db.prepare(
      "DELETE FROM key_value WHERE namespace = 'syncedAvailableModels' AND (key = ? OR substr(key, 1, ?) = ?)"
    );
    for (const key of uniqueKeys) {
      customRowsRemoved += Number(deleteCustomStmt.run(key).changes || 0);
      const keyPrefix = `${key}:`;
      syncedAvailableModelListsRemoved += Number(
        deleteSyncedStmt.run(key, keyPrefix.length, keyPrefix).changes || 0
      );
    }

    if (uniquePrefixes.length > 0) {
      const aliases = readModelAliasesSync();
      const deleteAliasStmt = db.prepare(
        "DELETE FROM key_value WHERE namespace = 'modelAliases' AND key = ?"
      );
      for (const [alias, value] of Object.entries(aliases)) {
        if (typeof value !== "string") continue;
        if (!uniquePrefixes.some((prefix) => value.startsWith(`${prefix}/`))) continue;
        deleteAliasStmt.run(alias);
        removedAliases.push(alias);
      }
    }
  })();

  if (uniqueKeys.includes("openrouter")) {
    clearPendingOpenRouterSeenModelIdsSync();
  }

  if (syncedAvailableModelListsRemoved > 0) {
    finishSyncedAvailableModelsWrite();
  } else if (customRowsRemoved > 0 || removedAliases.length > 0) {
    finishModelCatalogWriteWithBackup();
  } else {
    invalidateModelCatalogCache();
  }

  return {
    cleared: true,
    syncedAvailableModelListsRemoved,
    aliasChanges: { removed: removedAliases, assigned: [] },
  };
}
