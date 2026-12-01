/**
 * OpenRouter disk-cache opt-in baseline marker and transactional visibility policy.
 *
 * When `providerDefaultHiddenModels.openrouter` is enabled, we freeze whatever
 * model IDs were already in `openrouter-catalog.json` into `seenDiscoveredModels`
 * and record a baseline flag so later disk-cache refreshes or external cache
 * replacements cannot silently expose newly added OpenRouter models unhidden.
 */

import { getDbInstance } from "../core";
import {
  clearPendingOpenRouterSeenModelIdsSync,
  readCachedOpenRouterCatalogModelIdsSync,
  readPendingOpenRouterSeenModelIdsSync,
} from "@/lib/catalog/openrouterCatalogCacheReader";
import { isProviderDefaultHiddenModelsEnabled } from "@/shared/utils/providerDefaultHiddenModels";
import { getProviderStorageKeys } from "@/shared/utils/providerStorageKeys";
import {
  applyDefaultHiddenCompatOverridesInTx,
  collectKnownCustomLowerIdsSync,
  collectKnownModelIdsSync,
  isOpenRouterOptInBaselineSeededSync,
  recordSeenModelIdsInTx,
  recordSeenModelIdsSync,
} from "./compat";
import { finishModelCatalogWriteWithBackup } from "./modelCatalogWriteSignals";
import { getKeyValue } from "./shared";

export { isOpenRouterOptInBaselineSeededSync };

const OPENROUTER_OPTIN_SEEDED_NAMESPACE = "openrouterCatalogBaseline";
const SEEN_DISCOVERED_MODELS_NAMESPACE = "seenDiscoveredModels";
const OPENROUTER_KEY = "openrouter";

function normalizeIds(ids: readonly string[]): string[] {
  const out = new Set<string>();
  for (const raw of ids) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (trimmed) out.add(trimmed);
  }
  return [...out];
}

/**
 * Pure read-only check of `settings.providerDefaultHiddenModels` for OpenRouter.
 * Never writes onboarding rows (`setupComplete`/`requireLogin`) on headless DBs.
 */
export function isOpenRouterDefaultHiddenSettingEnabledSync(): boolean {
  const db = getDbInstance();
  const row = db
    .prepare(
      "SELECT value FROM key_value WHERE namespace = 'settings' AND key = 'providerDefaultHiddenModels'"
    )
    .get();
  const raw = getKeyValue(row).value;
  if (!raw) return false;
  try {
    return isProviderDefaultHiddenModelsEnabled(
      { providerDefaultHiddenModels: JSON.parse(raw) },
      OPENROUTER_KEY
    );
  } catch {
    return false;
  }
}

export function snapshotOpenRouterCatalogOptInBaselineInTx(cachedIds?: readonly string[]): void {
  const db = getDbInstance();
  const ids = normalizeIds([
    ...(cachedIds ?? readCachedOpenRouterCatalogModelIdsSync()),
    ...readPendingOpenRouterSeenModelIdsSync(),
  ]);
  const keys = getProviderStorageKeys(OPENROUTER_KEY);

  if (ids.length > 0) {
    const seen = new Set<string>();
    const selectStmt = db.prepare("SELECT value FROM key_value WHERE namespace = ? AND key = ?");
    for (const key of keys) {
      const raw = getKeyValue(selectStmt.get(SEEN_DISCOVERED_MODELS_NAMESPACE, key)).value;
      if (!raw) continue;
      try {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          for (const entry of parsed) {
            if (typeof entry === "string" && entry.trim()) seen.add(entry.trim());
          }
        }
      } catch {
        // Ignore malformed seen list
      }
    }
    const beforeSize = seen.size;
    for (const id of ids) seen.add(id);
    if (seen.size > beforeSize) {
      db.prepare("INSERT OR REPLACE INTO key_value (namespace, key, value) VALUES (?, ?, ?)").run(
        SEEN_DISCOVERED_MODELS_NAMESPACE,
        OPENROUTER_KEY,
        JSON.stringify([...seen])
      );
    }
  }

  db.prepare("INSERT OR REPLACE INTO key_value (namespace, key, value) VALUES (?, ?, ?)").run(
    OPENROUTER_OPTIN_SEEDED_NAMESPACE,
    OPENROUTER_KEY,
    "1"
  );
}

export function clearOpenRouterOptInBaselineInTx(): void {
  const db = getDbInstance();
  db.prepare("DELETE FROM key_value WHERE namespace = ? AND key = ?").run(
    OPENROUTER_OPTIN_SEEDED_NAMESPACE,
    OPENROUTER_KEY
  );
}

/**
 * Synchronize the OpenRouter opt-in baseline marker inside an active settings
 * transaction so setting toggle + revision bump + baseline commit atomically.
 * Returns `true` when the baseline state transitioned (caller invalidates cache after commit).
 */
export function syncOpenRouterBaselineWithSettingsInTx(
  prevOpenRouterEnabled: boolean,
  nextProviderDefaultHiddenModels: unknown
): boolean {
  const nextOpenRouterEnabled = isProviderDefaultHiddenModelsEnabled(
    { providerDefaultHiddenModels: nextProviderDefaultHiddenModels },
    OPENROUTER_KEY
  );
  if (!prevOpenRouterEnabled && nextOpenRouterEnabled) {
    snapshotOpenRouterCatalogOptInBaselineInTx();
    return true;
  }
  if (prevOpenRouterEnabled && !nextOpenRouterEnabled) {
    clearOpenRouterOptInBaselineInTx();
    return true;
  }
  return false;
}

export function snapshotOpenRouterCatalogOptInBaselineSync(cachedIds?: readonly string[]): void {
  getDbInstance().transaction(() => {
    snapshotOpenRouterCatalogOptInBaselineInTx(cachedIds);
  })();
  clearPendingOpenRouterSeenModelIdsSync();
}

export function clearOpenRouterOptInBaselineSync(): void {
  clearOpenRouterOptInBaselineInTx();
}

/**
 * Append seen OpenRouter catalog IDs into `seenDiscoveredModels` while opt-in is
 * disabled so models listed prior to opt-in (even if later dropped before the
 * toggle is flipped ON) are never misclassified as brand-new upon returning.
 * History-only write: never sets `openrouterCatalogBaseline`, `isHidden`,
 * onboarding settings, or bumps `getModelCatalogCacheVersion()`.
 */
export function recordOpenRouterSeenHistorySync(ids: readonly string[]): void {
  const normalized = normalizeIds(ids);
  if (normalized.length === 0) return;
  recordSeenModelIdsSync(OPENROUTER_KEY, getProviderStorageKeys(OPENROUTER_KEY), normalized);
}

/**
 * Commit OpenRouter default-hidden visibility inside ONE synchronous SQLite
 * transaction BEFORE `openrouter-catalog.json` is overwritten on disk.
 * If this transaction throws, the disk cache remains untouched.
 */
export function commitOpenRouterRefreshVisibilityPolicySync(
  freshIds: readonly string[],
  builtInIds: ReadonlySet<string>
): { hiddenIds: Set<string>; mutated: boolean } {
  const normalizedFreshIds = normalizeIds(freshIds);
  const providerKeys = getProviderStorageKeys(OPENROUTER_KEY);
  let hiddenIds = new Set<string>();
  let mutated = false;
  let pendingIds: string[] = [];

  getDbInstance().transaction(() => {
    pendingIds = normalizeIds(readPendingOpenRouterSeenModelIdsSync());
    const previousKnownIds = collectKnownModelIdsSync({ providerKeys, builtInIds });
    for (const id of pendingIds) previousKnownIds.add(id);
    const knownCustomLower = collectKnownCustomLowerIdsSync(providerKeys);

    let baselineMutated = false;
    if (!isOpenRouterOptInBaselineSeededSync()) {
      snapshotOpenRouterCatalogOptInBaselineInTx();
      baselineMutated = true;
    }

    const newIds = new Set(
      normalizedFreshIds.filter(
        (id) =>
          !previousKnownIds.has(id) &&
          !knownCustomLower.has(id.toLowerCase()) &&
          !builtInIds.has(id)
      )
    );
    const seenIds =
      pendingIds.length > 0
        ? normalizeIds([...pendingIds, ...normalizedFreshIds])
        : normalizedFreshIds;

    let seenMutated = false;
    if (newIds.size > 0) {
      hiddenIds = applyDefaultHiddenCompatOverridesInTx({
        canonicalId: OPENROUTER_KEY,
        providerKeys,
        newIds,
        seenIds,
      });
    } else if (seenIds.length > 0) {
      seenMutated = recordSeenModelIdsInTx(OPENROUTER_KEY, providerKeys, seenIds);
    }
    mutated = baselineMutated || hiddenIds.size > 0 || seenMutated;
  })();

  if (pendingIds.length > 0) clearPendingOpenRouterSeenModelIdsSync();
  if (hiddenIds.size > 0) finishModelCatalogWriteWithBackup();
  return { hiddenIds, mutated };
}

/**
 * Reconcile a fresh or stale `openrouter-catalog.json` disk cache hit against
 * SQLite visibility when `providerDefaultHiddenModels.openrouter` is enabled.
 * Fast-paths with zero DB writes when every cached ID is already known.
 */
export function reconcileOpenRouterDiskCacheVisibilitySync(
  cachedIds: readonly string[],
  builtInIds: ReadonlySet<string>
): { hiddenIds: Set<string> } {
  const normalizedCachedIds = normalizeIds(cachedIds);
  if (!isOpenRouterOptInBaselineSeededSync()) {
    snapshotOpenRouterCatalogOptInBaselineSync(normalizedCachedIds);
    return { hiddenIds: new Set() };
  }

  const providerKeys = getProviderStorageKeys(OPENROUTER_KEY);
  const prePendingIds = normalizeIds(readPendingOpenRouterSeenModelIdsSync());
  const knownIds = collectKnownModelIdsSync({ providerKeys, builtInIds });
  for (const id of prePendingIds) knownIds.add(id);
  const knownCustomLower = collectKnownCustomLowerIdsSync(providerKeys);
  const hasUnseen = normalizedCachedIds.some(
    (id) => !knownIds.has(id) && !knownCustomLower.has(id.toLowerCase()) && !builtInIds.has(id)
  );
  if (!hasUnseen && prePendingIds.length === 0) return { hiddenIds: new Set() };

  let hiddenIds = new Set<string>();
  let txPendingIds: string[] = [];
  getDbInstance().transaction(() => {
    txPendingIds = normalizeIds(readPendingOpenRouterSeenModelIdsSync());
    const txKnownIds = collectKnownModelIdsSync({ providerKeys, builtInIds });
    for (const id of txPendingIds) txKnownIds.add(id);
    const txKnownCustomLower = collectKnownCustomLowerIdsSync(providerKeys);
    const newIds = new Set(
      normalizedCachedIds.filter(
        (id) =>
          !txKnownIds.has(id) && !txKnownCustomLower.has(id.toLowerCase()) && !builtInIds.has(id)
      )
    );
    const seenIds =
      txPendingIds.length > 0
        ? normalizeIds([...txPendingIds, ...normalizedCachedIds])
        : normalizedCachedIds;
    if (newIds.size > 0) {
      hiddenIds = applyDefaultHiddenCompatOverridesInTx({
        canonicalId: OPENROUTER_KEY,
        providerKeys,
        newIds,
        seenIds,
      });
    } else if (seenIds.length > 0) {
      recordSeenModelIdsInTx(OPENROUTER_KEY, providerKeys, seenIds);
    }
  })();

  if (txPendingIds.length > 0) clearPendingOpenRouterSeenModelIdsSync();
  if (hiddenIds.size > 0) finishModelCatalogWriteWithBackup();
  return { hiddenIds };
}
