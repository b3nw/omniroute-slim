/** db/models/aliases.ts — model alias CRUD (modelAliases namespace, providerAliases namespace). */

import { getDbInstance } from "../core";
import { backupDbFile } from "../backup";
import { getKeyValue } from "./shared";
import { finishModelCatalogWriteWithBackup } from "./modelCatalogWriteSignals";
import { readModelAliasesSync } from "./readModelAliases";
import {
  getHiddenModelIdSetAcrossKeysSync,
  readCustomModelEntries,
  readSyncedModelIdsForKey,
} from "./compat";
import { resolveManagedModelAlias } from "@/shared/utils/providerModelAliases";

export { readModelAliasesSync };

export async function getModelAliases() {
  return readModelAliasesSync();
}

export async function setModelAlias(alias: string, model: unknown) {
  const db = getDbInstance();
  db.prepare(
    "INSERT OR REPLACE INTO key_value (namespace, key, value) VALUES ('modelAliases', ?, ?)"
  ).run(alias, JSON.stringify(model));
  finishModelCatalogWriteWithBackup();
}

export async function deleteModelAlias(alias: string) {
  const db = getDbInstance();
  db.prepare("DELETE FROM key_value WHERE namespace = 'modelAliases' AND key = ?").run(alias);
  finishModelCatalogWriteWithBackup();
}

/**
 * Cascade-delete every model-alias row that resolves to the given provider.
 *
 * Managed/imported aliases are stored as `key = <alias>`, `value = "<providerId>/<model>"`
 * (e.g. `setModelAlias("x-fast", "providerX/fast-model")`). When a custom provider is
 * removed, its connections and node are deleted but these alias rows are left behind,
 * which then block re-importing the same provider ("already exists" / no new models) — see
 * #1409. This removes every alias whose stored value begins with `<providerId>/`, so a
 * fresh import is unblocked.
 *
 * Only string values starting with the exact `"<providerId>/"` prefix match, so unrelated
 * providers and user-facing settings aliases (whose value is the bare alias, not a
 * `<providerId>/<model>` string) are left untouched.
 *
 * @returns the list of alias keys that were removed.
 */
// ──────── Provider-scoped aliases (#9068) ────────
// These survive rediscovery: an alias in this namespace is never touched by
// model sync, and always resolves the same way regardless of upstream ID changes.

export type ProviderAliasMap = Record<string, string>; // alias → upstream model ID

/**
 * Get the provider-scoped alias map for a given provider.
 * Returns `{}` when no aliases have been set.
 */
export function getProviderAliases(providerId: string): ProviderAliasMap {
  const db = getDbInstance();
  const row = db
    .prepare("SELECT value FROM key_value WHERE namespace = 'providerAliases' AND key = ?")
    .get(providerId);
  const parsed = getKeyValue(row).value;
  if (!parsed) return {};
  try {
    const v = JSON.parse(parsed);
    return typeof v === "object" && v !== null ? (v as ProviderAliasMap) : {};
  } catch {
    return {};
  }
}

/**
 * Set a provider-scoped alias.
 */
export function setProviderAlias(providerId: string, alias: string, upstreamModelId: string): void {
  const current = getProviderAliases(providerId);
  current[alias] = upstreamModelId;
  const db = getDbInstance();
  db.prepare(
    "INSERT OR REPLACE INTO key_value (namespace, key, value) VALUES ('providerAliases', ?, ?)"
  ).run(providerId, JSON.stringify(current));
  backupDbFile("pre-write");
}

/**
 * Remove a provider-scoped alias.
 */
export function removeProviderAlias(providerId: string, alias: string): void {
  const current = getProviderAliases(providerId);
  if (!(alias in current)) return;
  delete current[alias];
  const db = getDbInstance();
  if (Object.keys(current).length === 0) {
    db.prepare("DELETE FROM key_value WHERE namespace = 'providerAliases' AND key = ?").run(
      providerId
    );
  } else {
    db.prepare(
      "INSERT OR REPLACE INTO key_value (namespace, key, value) VALUES ('providerAliases', ?, ?)"
    ).run(providerId, JSON.stringify(current));
  }
  backupDbFile("pre-write");
}

export async function deleteModelAliasesForProvider(providerId: string): Promise<string[]> {
  const prefix = `${providerId}/`;
  const aliases = await getModelAliases();
  const removed: string[] = [];
  for (const [alias, value] of Object.entries(aliases)) {
    if (typeof value !== "string" || !value.startsWith(prefix)) continue;
    await deleteModelAlias(alias);
    removed.push(alias);
  }
  return removed;
}

export type ManagedModelAliasSyncParams = {
  storagePrefix: string;
  displayPrefix: string;
  storageKeys: readonly string[];
  targetModelIds: readonly string[];
  /** Retained non-synced model IDs (e.g. manual custom rows) whose existing visible aliases survive pruning. */
  preservedModelIds?: readonly string[];
  pruneMissing?: boolean;
  /** When set, re-reads live synced + custom inventory inside the TX and ignores absent IDs. */
  requireLiveInventoryForKeys?: readonly string[];
};

/**
 * Synchronize managed `modelAliases` inside an enclosing SQLite transaction.
 * Re-reads live `modelAliases`, visibility, and optional live inventory inside
 * the same TX so no concurrent hide or `DELETE ?all=true` can be overwritten.
 */
export function syncManagedModelAliasesInTx({
  storagePrefix,
  displayPrefix,
  storageKeys,
  targetModelIds,
  preservedModelIds,
  pruneMissing = true,
  requireLiveInventoryForKeys,
}: ManagedModelAliasSyncParams): {
  assignedAliases: string[];
  removedAliases: string[];
  storagePrefix: string;
  mutated: boolean;
} {
  const db = getDbInstance();
  const deleteStmt = db.prepare(
    "DELETE FROM key_value WHERE namespace = 'modelAliases' AND key = ?"
  );
  const upsertStmt = db.prepare(
    "INSERT OR REPLACE INTO key_value (namespace, key, value) VALUES ('modelAliases', ?, ?)"
  );
  const removedAliases: string[] = [];
  const assignedAliases: string[] = [];
  let mutated = false;

  let effectiveTargetIds = targetModelIds;
  if (requireLiveInventoryForKeys && requireLiveInventoryForKeys.length > 0) {
    const liveIds = new Set<string>();
    for (const key of requireLiveInventoryForKeys) {
      for (const id of readSyncedModelIdsForKey(key)) liveIds.add(id);
      for (const entry of readCustomModelEntries(key)) liveIds.add(entry.id);
    }
    effectiveTargetIds = targetModelIds.filter((id) => liveIds.has(id));
  }

  const existingAliasesRaw = readModelAliasesSync();
  const workingAliases: Record<string, string> = {};
  for (const [alias, value] of Object.entries(existingAliasesRaw)) {
    if (typeof value === "string") workingAliases[alias] = value;
  }

  const normalizedPreservedIds = (preservedModelIds ?? [])
    .map((id) => (typeof id === "string" ? id.trim() : ""))
    .filter(Boolean);
  const visibilityIds = Array.from(new Set([...effectiveTargetIds, ...normalizedPreservedIds]));
  const hiddenSet = getHiddenModelIdSetAcrossKeysSync(storageKeys, visibilityIds);

  const retainedFullModels = new Set(
    effectiveTargetIds.map((modelId) => `${storagePrefix}/${modelId}`)
  );
  for (const modelId of normalizedPreservedIds) {
    if (!hiddenSet.has(modelId)) {
      retainedFullModels.add(`${storagePrefix}/${modelId}`);
    }
  }

  if (pruneMissing) {
    for (const [alias, value] of Object.entries(workingAliases)) {
      if (!value.startsWith(`${storagePrefix}/`)) continue;
      if (retainedFullModels.has(value)) continue;
      deleteStmt.run(alias);
      delete workingAliases[alias];
      removedAliases.push(alias);
      mutated = true;
    }
  }

  const aliasesByFullModel = new Map<string, string[]>();
  for (const [alias, value] of Object.entries(workingAliases)) {
    const list = aliasesByFullModel.get(value);
    if (list) list.push(alias);
    else aliasesByFullModel.set(value, [alias]);
  }

  for (const modelId of effectiveTargetIds) {
    const fullModel = `${storagePrefix}/${modelId}`;
    if (hiddenSet.has(modelId)) {
      const existingForModel = aliasesByFullModel.get(fullModel);
      if (existingForModel) {
        for (const alias of existingForModel) {
          deleteStmt.run(alias);
          delete workingAliases[alias];
          removedAliases.push(alias);
          mutated = true;
        }
        aliasesByFullModel.delete(fullModel);
      }
      continue;
    }

    const alias = resolveManagedModelAlias({
      modelId,
      fullModel,
      providerDisplayAlias: displayPrefix,
      existingAliases: workingAliases,
    });
    if (!alias) continue;

    if (workingAliases[alias] !== fullModel) {
      upsertStmt.run(alias, JSON.stringify(fullModel));
      workingAliases[alias] = fullModel;
      const list = aliasesByFullModel.get(fullModel);
      if (list) list.push(alias);
      else aliasesByFullModel.set(fullModel, [alias]);
      mutated = true;
    }
    assignedAliases.push(alias);
  }

  return { assignedAliases, removedAliases, storagePrefix, mutated };
}

/**
 * Atomically synchronize managed `modelAliases` for a provider inside ONE
 * SQLite transaction.
 */
export function syncManagedModelAliasesSync(params: ManagedModelAliasSyncParams): {
  assignedAliases: string[];
  removedAliases: string[];
  storagePrefix: string;
} {
  const db = getDbInstance();
  let result = {
    assignedAliases: [] as string[],
    removedAliases: [] as string[],
    storagePrefix: params.storagePrefix,
    mutated: false,
  };

  db.transaction(() => {
    result = syncManagedModelAliasesInTx(params);
  })();

  if (result.mutated) finishModelCatalogWriteWithBackup();

  return {
    assignedAliases: result.assignedAliases,
    removedAliases: result.removedAliases,
    storagePrefix: result.storagePrefix,
  };
}
