/**
 * db/models.ts — Custom models, synced available models, and model-flag queries.
 * Compat overrides, model aliases, and MITM aliases have moved to sub-modules under
 * models/; this file re-exports their public APIs for backward compatibility.
 */

import { isRetiredGitHubCopilotModelId } from "@omniroute/open-sse/config/providers/registry/github/retiredModels.ts";

import type { SqliteAdapter } from "./adapters/types";
import { getDbInstance } from "./core";
import { getProviderConnectionsCount } from "./providers";
import { type JsonRecord, getKeyValue } from "./models/shared";
import {
  normalizeSyncedAvailableModels,
  type SyncedAvailableModel,
  type SyncedAvailableModelInput,
} from "./models/synced";
import {
  finishSyncedAvailableModelsWrite,
  persistCanonicalSyncedAvailableModels,
  scheduleReconcileAfterSyncWrite,
  writeCanonicalSyncedAvailableModelsSync,
} from "./models/syncedAvailableModelPersistence";
import { finishModelCatalogWriteWithBackup } from "./models/modelCatalogWriteSignals";
import { getActiveSyncedProvidersForSurface } from "./models/syncedModelSurface";
import type { ModelSurface } from "@omniroute/open-sse/services/modelEndpointPolicy.ts";
import {
  buildHiddenModelSet,
  hasCustomLowerEntries,
  hasExplicitVisibleEntries,
  isHiddenModelMatch,
  resolveProviderHiddenSet,
} from "@/shared/utils/hiddenModelMatch";
import { getProviderStorageKeysRequestedFirst } from "@/shared/utils/providerStorageKeys";
import {
  applyDefaultHiddenCompatOverridesInTx,
  collectKnownCustomLowerIdsSync,
  collectKnownModelIdsSync,
  getHiddenModelIdSetAcrossKeysSync,
  readCompatList,
  recordSeenModelIdsInTx,
  resolveModelCompatFlagAcrossKeys,
  resolveModelUpstreamExtraHeadersAcrossKeys,
  writeCompatList,
  deepMergeCompatByProtocol,
  compatByProtocolHasEntries,
  sanitizeUpstreamHeadersMap,
  removeModelCompatOverride,
  type CompatByProtocolMap,
  type CompatByProtocolPatchMap,
  type ModelCompatOverride,
} from "./models/compat";
import {
  addCustomModelSync,
  deleteImportedCustomModelsSync,
  persistManagedModelImportSync as persistManagedModelImportTx,
  pruneImportedCustomModelsInTx,
  type ManagedImportAliasSyncConfig,
} from "./models/importTx";

export {
  sanitizeUpstreamHeadersMap,
  getModelCompatOverrides,
  mergeModelCompatOverride,
  removeModelCompatOverride,
  clearSeenModelIdsAcrossKeysInTx,
  getCaseInsensitiveCustomIsHiddenAcrossKeys,
  getHiddenModelIdSetAcrossKeysSync,
  getOwnedCompatibleNodePrefixesSync,
  MODEL_COMPAT_PROTOCOL_KEYS,
  type ModelCompatProtocolKey,
  type ModelCompatPerProtocol,
  type ModelCompatOverride,
  type ModelCompatPatch,
} from "./models/compat";
export {
  addCustomModelWithDefaultHiddenSync,
  clearAllProviderModelsAcrossKeysSync,
  setModelIsHiddenAcrossKeysSync,
} from "./models/importTx";
export {
  getModelAliases,
  setModelAlias,
  deleteModelAlias,
  deleteModelAliasesForProvider,
  syncManagedModelAliasesSync,
} from "./models/aliases";
export { getMitmAlias, setMitmAliasAll } from "./models/mitmAlias";
export type { SyncedAvailableModel } from "./models/synced";

// ──────────────── Custom Models ────────────────

export async function getCustomModels(providerId?: string) {
  const db = getDbInstance();
  if (providerId) {
    const row = db
      .prepare("SELECT value FROM key_value WHERE namespace = 'customModels' AND key = ?")
      .get(providerId);
    const value = getKeyValue(row).value;
    return value ? JSON.parse(value) : [];
  }
  const rows = db
    .prepare("SELECT key, value FROM key_value WHERE namespace = 'customModels'")
    .all();
  const result: Record<string, unknown> = {};
  for (const row of rows) {
    const { key, value } = getKeyValue(row);
    if (!key || value === null) continue;
    result[key] = JSON.parse(value);
  }
  return result;
}

export async function getAllCustomModels() {
  const db = getDbInstance();
  const rows = db
    .prepare("SELECT key, value FROM key_value WHERE namespace = 'customModels'")
    .all();
  const result: Record<string, unknown> = {};
  for (const row of rows) {
    const { key, value } = getKeyValue(row);
    if (!key || value === null) continue;
    result[key] = JSON.parse(value);
  }
  return result;
}

/** Nested provider → model map of explicit custom-model vision overrides. */
export type CustomModelVisionOverrideMap = ReadonlyMap<string, ReadonlyMap<string, boolean>>;
export type CustomModelVisionDatabase = Pick<SqliteAdapter, "prepare">;

export interface CustomModelVisionOverrideReadOptions {
  /** Narrow test seam; production uses the canonical DB singleton. */
  getDatabase?: () => CustomModelVisionDatabase;
}

function readVisionOverrideFromModels(value: string | null, modelId: string): boolean | null {
  if (!value) return null;
  try {
    const models = JSON.parse(value) as unknown;
    if (!Array.isArray(models)) return null;
    const entry = models.find(
      (candidate): candidate is { id: string; supportsVision?: boolean } =>
        candidate !== null &&
        typeof candidate === "object" &&
        !Array.isArray(candidate) &&
        (candidate as { id?: unknown }).id === modelId
    );
    return entry && typeof entry.supportsVision === "boolean" ? entry.supportsVision : null;
  } catch {
    return null;
  }
}

/**
 * Resolve one explicit custom-model vision override. A supplied bulk map avoids
 * SQLite reads for request/build-local capability resolution.
 */
export function getCustomModelVisionOverride(
  providerId: string,
  modelId: string,
  bulk?: CustomModelVisionOverrideMap | null,
  options: CustomModelVisionOverrideReadOptions = {}
): boolean | null {
  try {
    if (bulk) return bulk.get(providerId)?.get(modelId) ?? null;
    const db = options.getDatabase?.() ?? getDbInstance();
    const row = db
      .prepare("SELECT value FROM key_value WHERE namespace = 'customModels' AND key = ?")
      .get(providerId);
    return readVisionOverrideFromModels(getKeyValue(row).value, modelId);
  } catch {
    return null;
  }
}

/** Bulk-load explicit custom-model vision overrides with one SQLite query. */
export function listCustomModelVisionOverrides(
  options: CustomModelVisionOverrideReadOptions = {}
): CustomModelVisionOverrideMap {
  try {
    const db = options.getDatabase?.() ?? getDbInstance();
    const rows = db
      .prepare("SELECT key, value FROM key_value WHERE namespace = 'customModels'")
      .all();
    const result = new Map<string, Map<string, boolean>>();
    for (const row of rows) {
      const { key, value } = getKeyValue(row);
      if (!key || !value) continue;
      try {
        const models = JSON.parse(value) as unknown;
        if (!Array.isArray(models)) continue;
        const byModel = new Map<string, boolean>();
        for (const candidate of models) {
          if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) continue;
          const { id, supportsVision } = candidate as {
            id?: unknown;
            supportsVision?: unknown;
          };
          if (typeof id === "string" && typeof supportsVision === "boolean") {
            byModel.set(id, supportsVision);
          }
        }
        if (byModel.size > 0) result.set(key, byModel);
      } catch {
        // Malformed custom-model rows do not participate in capability resolution.
      }
    }
    return result;
  } catch {
    return new Map<string, Map<string, boolean>>();
  }
}

export async function addCustomModel(
  providerId: string,
  modelId: string,
  modelName?: string,
  source = "manual",
  apiFormat:
    | "chat-completions"
    | "responses"
    | "embeddings"
    | "rerank"
    | "audio-transcriptions"
    | "audio-speech"
    | "images-generations"
    | "video" = "chat-completions",
  supportedEndpoints: string[] = ["chat"],
  // #2905: optional per-model wire format override (e.g. "claude" for an
  // opencode-go custom model). When unset, routing falls back to the provider
  // default format.
  targetFormat?: string,
  // #1294: optional per-model token limits supplied from the "add custom model"
  // form. Persisted under the same keys the /v1/models catalog reads back.
  tokenLimits: { inputTokenLimit?: number; outputTokenLimit?: number } = {},
  // #1904: optional manual vision-capability override for the "add custom model"
  // form — read back by getCustomVisionCapabilityFields() in the /v1/models catalog.
  supportsVision?: boolean,
  // #9820: optional video-generation job preset (e.g. "agnes-video-job") for
  // custom OpenAI-compatible video models. Persisted on the model row; the
  // /v1/videos/generations handler reads it back to pick the job/poll path.
  generationConfig?: { preset: string },
  isFree?: boolean
) {
  const model = {
    id: modelId,
    name: modelName || modelId,
    source,
    apiFormat,
    supportedEndpoints,
    ...(targetFormat ? { targetFormat } : {}),
    ...(tokenLimits.inputTokenLimit != null
      ? { inputTokenLimit: tokenLimits.inputTokenLimit }
      : {}),
    ...(tokenLimits.outputTokenLimit != null
      ? { outputTokenLimit: tokenLimits.outputTokenLimit }
      : {}),
    ...(typeof supportsVision === "boolean" ? { supportsVision } : {}),
    ...(typeof isFree === "boolean" ? { isFree } : {}),
    ...(generationConfig && generationConfig.preset ? { generationConfig } : {}),
  };
  return addCustomModelSync(providerId, model);
}

/**
 * Replace the entire custom models list for a provider.
 * Preserves per-model compatibility overrides for models that still exist.
 */
export async function replaceCustomModels(
  providerId: string,
  models: Array<{
    id: string;
    name?: string;
    source?: string;
    apiFormat?: string;
    supportedEndpoints?: string[];
    inputTokenLimit?: number;
    outputTokenLimit?: number;
    description?: string;
    supportsThinking?: boolean;
    targetFormat?: string;
    generationConfig?: { preset?: string };
    isFree?: boolean;
  }>,
  { allowEmpty = false }: { allowEmpty?: boolean } = {}
) {
  // Guard: skip destructive clear when the caller hasn't explicitly opted in.
  // This prevents callers from wiping manually added models when the
  // upstream /models endpoint fails, times out, or returns an empty list.
  if (models.length === 0 && !allowEmpty) {
    const existing = await getCustomModels(providerId);
    return Array.isArray(existing) ? existing : [];
  }

  const db = getDbInstance();
  const existing = await getCustomModels(providerId);
  const existingMap = new Map<string, JsonRecord>();
  if (Array.isArray(existing)) {
    for (const m of existing) {
      if (m && typeof m === "object" && m.id) existingMap.set(m.id, m);
    }
  }

  // Merge: keep existing per-model compat flags if model still exists
  const merged = models.map((m) => {
    const prev = existingMap.get(m.id);
    // `customModels` is also the user-owned metadata overlay for a same-id
    // synced model. Preserve every defined field instead of maintaining a
    // lossy allowlist here (for example supportsVision and future capabilities).
    const definedModelMetadata = Object.fromEntries(
      Object.entries(m).filter(([, value]) => value !== undefined)
    );
    return {
      ...(prev || {}),
      ...definedModelMetadata,
      id: m.id,
      name: m.name || m.id,
      source: m.source || "auto-sync",
      apiFormat: m.apiFormat || (prev as any)?.apiFormat || "chat-completions",
      supportedEndpoints: m.supportedEndpoints || (prev as any)?.supportedEndpoints || ["chat"],
      // #2905: preserve a per-model targetFormat override (new value wins, else prev).
      ...(m.targetFormat
        ? { targetFormat: m.targetFormat }
        : (prev as any)?.targetFormat
          ? { targetFormat: (prev as any).targetFormat }
          : {}),
      // #9820: preserve a video job preset across auto-sync (new value wins,
      // else prev — so sync overwrites don't drop a job-config model).
      ...(m.generationConfig?.preset
        ? { generationConfig: { preset: m.generationConfig.preset } }
        : (prev as any)?.generationConfig?.preset
          ? { generationConfig: { preset: (prev as any).generationConfig.preset } }
          : {}),
      // Preserve metadata from provider API (or previous sync)
      ...(m.inputTokenLimit != null
        ? { inputTokenLimit: m.inputTokenLimit }
        : (prev as any)?.inputTokenLimit != null
          ? { inputTokenLimit: (prev as any).inputTokenLimit }
          : {}),
      ...(m.outputTokenLimit != null
        ? { outputTokenLimit: m.outputTokenLimit }
        : (prev as any)?.outputTokenLimit != null
          ? { outputTokenLimit: (prev as any).outputTokenLimit }
          : {}),
      ...(m.description != null
        ? { description: m.description }
        : (prev as any)?.description != null
          ? { description: (prev as any).description }
          : {}),
      ...(m.supportsThinking != null
        ? { supportsThinking: m.supportsThinking }
        : (prev as any)?.supportsThinking != null
          ? { supportsThinking: (prev as any).supportsThinking }
          : {}),
      // Preserve existing compat flags
      ...(prev && (prev as any).normalizeToolCallId !== undefined
        ? { normalizeToolCallId: (prev as any).normalizeToolCallId }
        : {}),
      ...(prev && (prev as any).preserveOpenAIDeveloperRole !== undefined
        ? { preserveOpenAIDeveloperRole: (prev as any).preserveOpenAIDeveloperRole }
        : {}),
      ...(prev && (prev as any).compatByProtocol
        ? { compatByProtocol: (prev as any).compatByProtocol }
        : {}),
      ...(prev && (prev as any).upstreamHeaders
        ? { upstreamHeaders: (prev as any).upstreamHeaders }
        : {}),
    };
  });

  if (merged.length === 0) {
    db.prepare("DELETE FROM key_value WHERE namespace = 'customModels' AND key = ?").run(
      providerId
    );
  } else {
    db.prepare(
      "INSERT OR REPLACE INTO key_value (namespace, key, value) VALUES ('customModels', ?, ?)"
    ).run(providerId, JSON.stringify(merged));
  }

  finishModelCatalogWriteWithBackup();
  return merged;
}

/**
 * Remove provider-level models created by discovery/import while preserving
 * models the user added manually and any persisted visibility/compat overrides.
 * Returns the removed model IDs.
 */
export async function deleteImportedCustomModels(providerId: string): Promise<string[]> {
  return deleteImportedCustomModelsSync(providerId);
}

/**
 * Atomically prune imported custom rows (`source` in imported / api-sync / auto-sync)
 * in one synchronous SQLite transaction while preserving every manual row currently
 * in the database (including any manual `addCustomModel` committed right before this
 * call) and migrating removed rows' non-default compat flags.
 */
export function pruneImportedCustomModelsSync(providerId: string): {
  previousModels: JsonRecord[];
  persistedModels: JsonRecord[];
  removedModels: JsonRecord[];
} {
  const db = getDbInstance();
  let result = {
    previousModels: [] as JsonRecord[],
    persistedModels: [] as JsonRecord[],
    removedModels: [] as JsonRecord[],
    compatChanged: false,
  };

  db.transaction(() => {
    result = pruneImportedCustomModelsInTx(providerId);
  })();

  if (result.removedModels.length > 0 || result.compatChanged) {
    finishModelCatalogWriteWithBackup();
  }
  return {
    previousModels: result.previousModels,
    persistedModels: result.persistedModels,
    removedModels: result.removedModels,
  };
}

export async function getCustomModelsAcrossKeys(
  keys: readonly string[]
): Promise<Array<JsonRecord & { id: string; supportedEndpoints?: string[] }>> {
  const byId = new Map<string, JsonRecord & { id: string; supportedEndpoints?: string[] }>();
  for (const key of keys) {
    const rows = await getCustomModels(key);
    for (const row of (Array.isArray(rows) ? rows : []) as JsonRecord[]) {
      const id = typeof row?.id === "string" ? row.id : null;
      if (id && !byId.has(id)) {
        byId.set(id, row as JsonRecord & { id: string; supportedEndpoints?: string[] });
      }
    }
  }
  return [...byId.values()];
}

export async function updateCustomModelAcrossKeys(
  keys: readonly string[],
  modelId: string,
  updates: Parameters<typeof updateCustomModel>[2]
): Promise<JsonRecord | null> {
  let firstUpdated: JsonRecord | null = null;
  for (const key of keys) {
    const updated = await updateCustomModel(key, modelId, updates);
    if (updated && firstUpdated === null) {
      firstUpdated = updated as JsonRecord;
    }
  }
  return firstUpdated;
}

export async function removeCustomModel(
  providerId: string,
  modelId: string,
  options?: { preserveCompatVisibility?: boolean; preserveRemovedRowVisibility?: boolean }
) {
  const db = getDbInstance();
  const row = db
    .prepare("SELECT value FROM key_value WHERE namespace = 'customModels' AND key = ?")
    .get(providerId);
  if (!row) return false;

  const value = getKeyValue(row).value;
  if (!value) return false;
  const models = JSON.parse(value);
  const before = models.length;
  const removedRow = models.find((m: JsonRecord) => m.id === modelId) as JsonRecord | undefined;
  const filtered = models.filter((m: JsonRecord) => m.id !== modelId);

  if (filtered.length === before) return false;

  if (filtered.length === 0) {
    db.prepare("DELETE FROM key_value WHERE namespace = 'customModels' AND key = ?").run(
      providerId
    );
  } else {
    db.prepare("UPDATE key_value SET value = ? WHERE namespace = 'customModels' AND key = ?").run(
      JSON.stringify(filtered),
      providerId
    );
  }

  if (options?.preserveCompatVisibility || options?.preserveRemovedRowVisibility) {
    const compatList = readCompatList(providerId);
    const existing = compatList.find((e) => e.id === modelId);
    if (options?.preserveCompatVisibility && existing && typeof existing.isHidden === "boolean") {
      const preserved: ModelCompatOverride = {
        id: modelId,
        isHidden: existing.isHidden,
        ...(existing.defaultHidden === true ? { defaultHidden: true } : {}),
      };
      writeCompatList(
        providerId,
        compatList.map((e) => (e.id === modelId ? preserved : e))
      );
    } else if (
      options?.preserveRemovedRowVisibility &&
      removedRow &&
      typeof removedRow.isHidden === "boolean"
    ) {
      const preserved: ModelCompatOverride = {
        id: modelId,
        isHidden: Boolean(removedRow.isHidden),
        ...(removedRow.defaultHidden === true && removedRow.isHidden
          ? { defaultHidden: true }
          : {}),
      };
      writeCompatList(
        providerId,
        existing
          ? compatList.map((e) => (e.id === modelId ? preserved : e))
          : [...compatList, preserved]
      );
    } else {
      removeModelCompatOverride(providerId, modelId);
    }
  } else {
    removeModelCompatOverride(providerId, modelId);
  }
  finishModelCatalogWriteWithBackup();
  return true;
}

/**
 * Synchronously check whether `modelId` exists in `syncedAvailableModels` under
 * any storage key in `keys`.
 */
export function hasSyncedAvailableModelAcrossKeysSync(
  keys: readonly string[],
  modelId: string
): boolean {
  const db = getDbInstance();
  const stmt = db.prepare(
    "SELECT key, value FROM key_value WHERE namespace = 'syncedAvailableModels' AND key LIKE ?"
  );
  for (const k of keys) {
    const prefix = `${k}:`;
    for (const row of stmt.all(`${prefix}%`)) {
      const { key, value } = getKeyValue(row);
      if (!key || value === null || !key.startsWith(prefix)) continue;
      try {
        if (normalizeSyncedAvailableModels(JSON.parse(value), k).some((m) => m.id === modelId)) {
          return true;
        }
      } catch {
        // Ignore malformed synced rows
      }
    }
  }
  return false;
}

// ──────────────── Synced Available Models ────────────────
// Storage: namespace = 'syncedAvailableModels', key = '<providerId>:<connectionId>'
// Each connection stores its own model list. Reads union across all connections
// for a provider. Deleting a connection removes only its models.

/**
 * Get synced available models for a specific provider connection.
 */
export async function getSyncedAvailableModelsForConnection(
  providerId: string,
  connectionId: string
): Promise<SyncedAvailableModel[]> {
  const db = getDbInstance();
  const key = `${providerId}:${connectionId}`;
  const row = db
    .prepare("SELECT value FROM key_value WHERE namespace = 'syncedAvailableModels' AND key = ?")
    .get(key);
  const value = getKeyValue(row).value;
  if (!value) return [];
  try {
    const models = JSON.parse(value);
    return normalizeSyncedAvailableModels(models, providerId);
  } catch {
    return [];
  }
}

function readSyncedAvailableModelsSync(providerId: string): SyncedAvailableModel[] {
  const db = getDbInstance();
  const rows = db
    .prepare(
      "SELECT key, value FROM key_value WHERE namespace = 'syncedAvailableModels' AND key LIKE ?"
    )
    .all(`${providerId}:%`);
  const map = new Map<string, SyncedAvailableModel>();
  for (const row of rows) {
    const { key, value } = getKeyValue(row);
    if (!key || value === null) continue;
    const models = normalizeSyncedAvailableModels(JSON.parse(value), providerId);
    for (const m of models) {
      if (m.id) map.set(m.id, m);
    }
  }
  return Array.from(map.values());
}

/**
 * Get all synced available models for a provider, unioned across all connections.
 */
export async function getSyncedAvailableModels(
  providerId: string
): Promise<SyncedAvailableModel[]> {
  return readSyncedAvailableModelsSync(providerId);
}

export const SYNCED_AVAILABLE_MODELS_MALFORMED = Symbol("syncedAvailableModelsMalformed");
export type SyncedAvailableModelsByConnection = Record<string, SyncedAvailableModel[]> & {
  [SYNCED_AVAILABLE_MODELS_MALFORMED]?: true;
};

/**
 * Get synced available models for a provider grouped by connection id.
 * A non-enumerable symbol marks malformed persisted rows so strict callers can
 * fail closed without changing the existing Record-shaped API.
 */
export async function getSyncedAvailableModelsByConnection(
  providerId: string
): Promise<SyncedAvailableModelsByConnection> {
  const db = getDbInstance();
  const prefix = `${providerId}:`;
  const rows = db
    .prepare(
      "SELECT key, value FROM key_value WHERE namespace = 'syncedAvailableModels' AND key LIKE ?"
    )
    .all(`${prefix}%`);
  const result: SyncedAvailableModelsByConnection = {};
  for (const row of rows) {
    const { key, value } = getKeyValue(row);
    if (!key || value === null || !key.startsWith(prefix)) continue;
    try {
      const connectionId = key.slice(prefix.length);
      result[connectionId] = normalizeSyncedAvailableModels(JSON.parse(value), providerId);
    } catch {
      Object.defineProperty(result, SYNCED_AVAILABLE_MODELS_MALFORMED, {
        value: true,
        enumerable: false,
      });
    }
  }
  return result;
}

/**
 * Union synced available models grouped by connection id across all storage keys
 * for a provider (requested alias + canonical id).
 */
export async function getSyncedAvailableModelsByConnectionAcrossKeys(
  keys: readonly string[]
): Promise<SyncedAvailableModelsByConnection> {
  const merged: SyncedAvailableModelsByConnection = {};
  for (const key of new Set(keys.filter(Boolean))) {
    const byConn = await getSyncedAvailableModelsByConnection(key);
    if (byConn[SYNCED_AVAILABLE_MODELS_MALFORMED]) {
      Object.defineProperty(merged, SYNCED_AVAILABLE_MODELS_MALFORMED, {
        value: true,
        enumerable: false,
      });
    }
    for (const [connId, models] of Object.entries(byConn)) {
      const existing = merged[connId];
      if (!existing) {
        merged[connId] = [...models];
      } else {
        const seen = new Set(existing.map((m) => m.id));
        for (const m of models) {
          if (!seen.has(m.id)) {
            existing.push(m);
            seen.add(m.id);
          }
        }
      }
    }
  }
  return merged;
}

/**
 * Get all synced available models across all providers.
 */
export async function getAllSyncedAvailableModels(): Promise<
  Record<string, SyncedAvailableModel[]>
> {
  const db = getDbInstance();
  const rows = db
    .prepare("SELECT key, value FROM key_value WHERE namespace = 'syncedAvailableModels'")
    .all();
  // Group by providerId (before the colon)
  const byProvider = new Map<string, Map<string, SyncedAvailableModel>>();
  for (const row of rows) {
    const { key, value } = getKeyValue(row);
    if (!key || value === null) continue;
    const providerId = key.split(":")[0];
    if (!byProvider.has(providerId)) byProvider.set(providerId, new Map());
    const models = normalizeSyncedAvailableModels(JSON.parse(value), providerId);
    const map = byProvider.get(providerId)!;
    for (const m of models) {
      if (m.id) map.set(m.id, m);
    }
  }
  const result: Record<string, SyncedAvailableModel[]> = {};
  for (const [providerId, map] of byProvider) {
    result[providerId] = Array.from(map.values());
  }
  return result;
}

/**
 * Find active providers whose synchronized catalog contains the model ID (or an
 * Ollama host's `:latest` alias) for the request surface (default chat; untagged
 * rows always match), from the same connection-scoped rows /v1/models reads.
 */
export async function getActiveProvidersWithSyncedModel(
  modelId: string,
  options: { surface?: ModelSurface } = {}
): Promise<string[]> {
  return getActiveSyncedProvidersForSurface(modelId, options.surface ?? "chat").filter(
    (provider) => !isRetiredGitHubCopilotModelId(provider, modelId)
  );
}

/**
 * Replace the model list for a specific connection.
 * Key format: '<providerId>:<connectionId>'
 */
export async function replaceSyncedAvailableModelsForConnection(
  providerId: string,
  connectionId: string,
  models: SyncedAvailableModelInput[]
): Promise<SyncedAvailableModel[]> {
  const key = `${providerId}:${connectionId}`;
  const normalizedModels = normalizeSyncedAvailableModels(models, providerId);
  persistCanonicalSyncedAvailableModels(key, normalizedModels, normalizeSyncedAvailableModels);
  // Return the full unioned list for the provider
  return getSyncedAvailableModels(providerId);
}

/**
 * Atomically persist connection-scoped synced models AND apply default-hidden
 * compat overrides for genuinely new ids in ONE synchronous SQLite transaction.
 * If either write fails, SQLite rolls back both namespaces cleanly.
 */
export function persistSyncedModelsWithDefaultHiddenSync({
  providerId,
  connectionId,
  canonicalId,
  providerKeys,
  models,
  shouldDefaultHide,
  builtInIds,
  previousKnownIdsOverride,
}: {
  providerId: string;
  connectionId: string;
  canonicalId: string;
  providerKeys: readonly string[];
  models: SyncedAvailableModelInput[];
  shouldDefaultHide: boolean;
  builtInIds?: ReadonlySet<string>;
  previousKnownIdsOverride?: ReadonlySet<string>;
}): {
  syncedAvailableModels: SyncedAvailableModel[];
  hiddenIds: Set<string>;
  syncedChanged: boolean;
} {
  const db = getDbInstance();
  const key = `${providerId}:${connectionId}`;
  const normalized = normalizeSyncedAvailableModels(models, providerId);
  let syncedChanged = false;
  let hiddenIds = new Set<string>();
  let syncedAvailableModels: SyncedAvailableModel[] = [];

  db.transaction(() => {
    const knownIds =
      shouldDefaultHide && normalized.length > 0
        ? (previousKnownIdsOverride ?? collectKnownModelIdsSync({ providerKeys, builtInIds }))
        : null;
    const knownCustomLower =
      shouldDefaultHide && normalized.length > 0
        ? collectKnownCustomLowerIdsSync(providerKeys)
        : null;

    recordSeenModelIdsInTx(
      canonicalId,
      providerKeys,
      normalized.map((model) => model.id)
    );

    syncedChanged = writeCanonicalSyncedAvailableModelsSync(key, normalized, (raw) =>
      normalizeSyncedAvailableModels(raw, providerId)
    );

    if (shouldDefaultHide && normalized.length > 0 && knownIds) {
      const newIds = new Set<string>();
      for (const model of normalized) {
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

    syncedAvailableModels = readSyncedAvailableModelsSync(providerId);
  })();

  if (syncedChanged) {
    finishSyncedAvailableModelsWrite();
    scheduleReconcileAfterSyncWrite();
  } else if (hiddenIds.size > 0) {
    finishModelCatalogWriteWithBackup();
  }

  return { syncedAvailableModels, hiddenIds, syncedChanged };
}

/**
 * Single atomic transaction for managed model import: captures known ids BEFORE
 * pruning legacy imported custom rows, persists connection synced models, prunes
 * stale connection rows, applies defaultHidden overrides, and returns post-prune union.
 */
export function persistManagedModelImportSync(params: {
  providerId: string;
  connectionId: string;
  canonicalId: string;
  providerKeys: readonly string[];
  models: SyncedAvailableModelInput[];
  shouldPersistSynced: boolean;
  shouldDefaultHide: boolean;
  builtInIds?: ReadonlySet<string>;
  allowedConnectionIds: readonly string[];
  previousKnownIdsOverride?: ReadonlySet<string>;
  managedAliasSync?: ManagedImportAliasSyncConfig;
}) {
  const normalizedModels = normalizeSyncedAvailableModels(params.models, params.providerId);
  return persistManagedModelImportTx({
    ...params,
    normalizedModels,
    normalizeModels: (raw) => normalizeSyncedAvailableModels(raw, params.providerId),
    readSyncedModelsSync: readSyncedAvailableModelsSync,
  });
}

/**
 * Remove a single synced available model from all connections of a provider.
 * Returns true if the model was found and removed from at least one connection.
 */
export async function removeSyncedAvailableModel(
  providerId: string,
  modelId: string
): Promise<boolean> {
  const db = getDbInstance();
  const prefix = `${providerId}:`;
  const rows = db
    .prepare(
      "SELECT key, value FROM key_value WHERE namespace = 'syncedAvailableModels' AND key LIKE ?"
    )
    .all(`${prefix}%`);

  let removedAny = false;
  const removeModel = db.transaction(() => {
    for (const row of rows) {
      const { key, value } = getKeyValue(row);
      if (!key || value === null) continue;

      let parsedModels: unknown;
      try {
        parsedModels = JSON.parse(value);
      } catch (error) {
        console.warn(`[DB] Skipping malformed syncedAvailableModels entry for key ${key}:`, error);
        continue;
      }

      const models = normalizeSyncedAvailableModels(parsedModels, providerId);
      const filtered = models.filter((m) => m.id !== modelId);
      if (filtered.length !== models.length) {
        removedAny = true;
        if (filtered.length === 0) {
          db.prepare(
            "DELETE FROM key_value WHERE namespace = 'syncedAvailableModels' AND key = ?"
          ).run(key);
        } else {
          db.prepare(
            "UPDATE key_value SET value = ? WHERE namespace = 'syncedAvailableModels' AND key = ?"
          ).run(JSON.stringify(filtered), key);
        }
      }
    }
  });

  removeModel();
  if (removedAny) finishSyncedAvailableModelsWrite();
  return removedAny;
}

/**
 * Delete all synced models for a specific connection.
 * Returns the remaining unioned list for the provider.
 */
export async function deleteSyncedAvailableModelsForConnection(
  providerId: string,
  connectionId: string
): Promise<SyncedAvailableModel[]> {
  const db = getDbInstance();
  const key = `${providerId}:${connectionId}`;
  const result = db
    .prepare("DELETE FROM key_value WHERE namespace = 'syncedAvailableModels' AND key = ?")
    .run(key);
  if (result.changes > 0) finishSyncedAvailableModelsWrite();
  return getSyncedAvailableModels(providerId);
}

/**
 * Clean model state after a provider connection has been deleted. Imported
 * provider-level models are removed only when no sibling connection remains.
 */
export async function cleanupProviderModelsAfterConnectionDelete(
  providerId: string,
  connectionId: string
): Promise<{
  remainingConnections: number;
  removedImportedModelIds: string[];
  remainingSyncedModels: SyncedAvailableModel[];
}> {
  const remainingSyncedModels = await deleteSyncedAvailableModelsForConnection(
    providerId,
    connectionId
  );
  const remainingConnections = getProviderConnectionsCount({ provider: providerId });
  const removedImportedModelIds =
    remainingConnections === 0 ? await deleteImportedCustomModels(providerId) : [];

  return { remainingConnections, removedImportedModelIds, remainingSyncedModels };
}

/**
 * Delete all synced models for every connection belonging to a provider.
 * Returns the number of connection-scoped synced model lists removed.
 */
export async function deleteSyncedAvailableModelsForProvider(providerId: string): Promise<number> {
  const db = getDbInstance();
  const keyPrefix = `${providerId}:`;
  const result = db
    .prepare(
      "DELETE FROM key_value WHERE namespace = 'syncedAvailableModels' AND substr(key, 1, ?) = ?"
    )
    .run(keyPrefix.length, keyPrefix);
  const changes = Number(result.changes || 0);
  if (changes > 0) finishSyncedAvailableModelsWrite();
  return changes;
}

/**
 * Prune stale synced available models for a provider, keeping only the specified allowed connection IDs.
 * Returns the number of keys deleted.
 */
export async function pruneStaleSyncedAvailableModelsForProvider(
  providerId: string,
  allowedConnectionIds: string[]
): Promise<number> {
  const db = getDbInstance();
  if (allowedConnectionIds.length === 0) {
    return deleteSyncedAvailableModelsForProvider(providerId);
  }
  const placeholders = allowedConnectionIds.map(() => "?").join(",");
  const keyPrefix = `${providerId}:`;
  const allowedKeys = allowedConnectionIds.map((id) => `${providerId}:${id}`);
  const result = db
    .prepare(
      `DELETE FROM key_value WHERE namespace = 'syncedAvailableModels' AND key LIKE ? AND key NOT IN (${placeholders})`
    )
    .run(`${keyPrefix}%`, ...allowedKeys);
  const changes = Number(result.changes || 0);
  if (changes > 0) finishSyncedAvailableModelsWrite();
  return changes;
}

/**
 * Apply a tri-state boolean override from `updates` onto `next`:
 * field absent → keep whatever `next` already carries; explicit `null` → clear
 * the override (callers fall back to their heuristic); anything else → persist
 * the coerced boolean.
 */
function applyTriStateBooleanOverride(
  next: JsonRecord,
  updates: Record<string, unknown>,
  field: string
): void {
  if (!Object.prototype.hasOwnProperty.call(updates, field)) return;
  if (updates[field] === null) {
    delete next[field];
    return;
  }
  next[field] = Boolean(updates[field]);
}

export async function updateCustomModel(
  providerId: string,
  modelId: string,
  updates: Record<string, unknown> = {}
) {
  const db = getDbInstance();
  const row = db
    .prepare("SELECT value FROM key_value WHERE namespace = 'customModels' AND key = ?")
    .get(providerId);
  if (!row) return null;

  const value = getKeyValue(row).value;
  if (!value) return null;

  const models = JSON.parse(value);
  const index = models.findIndex((m: JsonRecord) => m.id === modelId);
  if (index === -1) return null;

  const current = models[index];
  const currentCompat = (current as JsonRecord).compatByProtocol as CompatByProtocolMap | undefined;
  let mergedCompat: CompatByProtocolMap | undefined = currentCompat;
  if (updates.compatByProtocol === null) {
    mergedCompat = undefined;
  } else if (
    updates.compatByProtocol !== undefined &&
    typeof updates.compatByProtocol === "object" &&
    !Array.isArray(updates.compatByProtocol)
  ) {
    mergedCompat = deepMergeCompatByProtocol(
      currentCompat,
      updates.compatByProtocol as CompatByProtocolPatchMap
    );
    if (!compatByProtocolHasEntries(mergedCompat)) mergedCompat = undefined;
  }

  const next: JsonRecord = {
    ...current,
    ...(updates.modelName !== undefined ? { name: updates.modelName || current.name } : {}),
    ...(updates.apiFormat !== undefined ? { apiFormat: updates.apiFormat } : {}),
    ...(updates.targetFormat !== undefined ? { targetFormat: updates.targetFormat } : {}),
    ...(updates.supportedEndpoints !== undefined
      ? { supportedEndpoints: updates.supportedEndpoints }
      : {}),
    ...(updates.normalizeToolCallId !== undefined
      ? { normalizeToolCallId: Boolean(updates.normalizeToolCallId) }
      : {}),
    ...(updates.isHidden !== undefined ? { isHidden: Boolean(updates.isHidden) } : {}),
  };
  // An explicit visibility write ends a discovery default, except the default itself.
  if (updates.isHidden !== undefined) {
    if (updates.defaultHidden === true && Boolean(updates.isHidden)) next.defaultHidden = true;
    else delete next.defaultHidden;
  }
  applyTriStateBooleanOverride(next, updates, "preserveOpenAIDeveloperRole");
  // #1904: manual vision-capability override — `null` clears back to the
  // id-based heuristic in getCustomVisionCapabilityFields().
  applyTriStateBooleanOverride(next, updates, "supportsVision");
  applyTriStateBooleanOverride(next, updates, "isFree");
  if (updates.compatByProtocol !== undefined) {
    if (mergedCompat && compatByProtocolHasEntries(mergedCompat)) {
      next.compatByProtocol = mergedCompat;
    } else {
      delete next.compatByProtocol;
    }
  }

  if (Object.prototype.hasOwnProperty.call(updates, "upstreamHeaders")) {
    const uh = updates.upstreamHeaders;
    if (uh === null || uh === undefined) {
      delete next.upstreamHeaders;
    } else if (typeof uh === "object" && !Array.isArray(uh)) {
      const s = sanitizeUpstreamHeadersMap(uh as Record<string, unknown>);
      if (Object.keys(s).length === 0) delete next.upstreamHeaders;
      else next.upstreamHeaders = s;
    }
  }

  // #9820: optional video-generation job preset. Mirrors the upstreamHeaders
  // pattern: `null`/`undefined` clears a previously set preset; a well-formed
  // object replaces it verbatim.
  if (Object.prototype.hasOwnProperty.call(updates, "generationConfig")) {
    const gc = updates.generationConfig;
    if (gc === null || gc === undefined) {
      delete next.generationConfig;
    } else if (typeof gc === "object" && !Array.isArray(gc)) {
      next.generationConfig = gc;
    }
  }

  models[index] = next;

  db.prepare("UPDATE key_value SET value = ? WHERE namespace = 'customModels' AND key = ?").run(
    JSON.stringify(models),
    providerId
  );

  finishModelCatalogWriteWithBackup();
  return next;
}

/** Single custom model row from key_value customModels, or null */
function getCustomModelRow(providerId: string, modelId: string): JsonRecord | null {
  const db = getDbInstance();
  const row = db
    .prepare("SELECT value FROM key_value WHERE namespace = 'customModels' AND key = ?")
    .get(providerId);
  const value = getKeyValue(row).value;
  if (!value) return null;
  try {
    const models = JSON.parse(value) as unknown;
    if (!Array.isArray(models)) return null;
    const isIdMatch = (x: unknown, id: string): boolean => {
      if (!x || typeof x !== "object" || Array.isArray(x)) return false;
      return (x as { id?: string }).id === id;
    };
    // #7364: exact match first; case-insensitive fallback so "glm-4.6V" resolves a
    // custom model saved as "glm-4.6v" (see lookupCustomModelMeta in
    // src/sse/services/model.ts for the sibling lookup this mirrors).
    const m = (models.find((x: unknown) => isIdMatch(x, modelId)) ??
      models.find(
        (x: unknown) =>
          x &&
          typeof x === "object" &&
          !Array.isArray(x) &&
          typeof (x as { id?: string }).id === "string" &&
          ((x as { id: string }).id as string).toLowerCase() === modelId.toLowerCase()
      )) as JsonRecord | undefined;
    return m ?? null;
  } catch {
    return null;
  }
}

/**
 * Whether the given provider/model has "normalize tool call id" (9-char Mistral-style) enabled.
 * Custom model row wins; otherwise {@link getModelCompatOverrides}.
 * When `sourceFormat` is one of `openai` | `openai-responses` | `claude`, per-protocol
 * `compatByProtocol[sourceFormat].normalizeToolCallId` overrides the legacy top-level flag.
 */
export function getModelNormalizeToolCallId(
  providerId: string,
  modelId: string,
  sourceFormat?: string | null
): boolean {
  return Boolean(
    resolveModelCompatFlagAcrossKeys(providerId, modelId, sourceFormat, "normalizeToolCallId")
  );
}

/**
 * Explicit preserve-openai-developer preference for this provider/model.
 * `undefined` = unset → routing keeps legacy default (preserve developer for OpenAI format).
 * `false` = map developer → system (e.g. MiniMax). `true` = keep developer.
 * Per-protocol overrides live under `compatByProtocol[sourceFormat]` when `sourceFormat` matches.
 */
export function getModelPreserveOpenAIDeveloperRole(
  providerId: string,
  modelId: string,
  sourceFormat?: string | null
): boolean | undefined {
  return resolveModelCompatFlagAcrossKeys(
    providerId,
    modelId,
    sourceFormat,
    "preserveOpenAIDeveloperRole"
  );
}

/**
 * Check if the model is flagged as hidden from the public catalog.
 */
export function getModelIsHidden(providerId: string, modelId: string): boolean {
  return getHiddenModelIdSetAcrossKeysSync(getProviderStorageKeysRequestedFirst(providerId), [
    modelId,
  ]).has(modelId);
}

/**
 * {@link getModelIsHidden} across several storage keys (canonical / alias / raw):
 * a custom-row flag under any key wins, then compat flags, where an explicit
 * operator choice beats a discovery default (`defaultHidden`).
 */
export function getModelIsHiddenAcrossKeys(keys: readonly string[], modelId: string): boolean {
  return getHiddenModelIdSetAcrossKeysSync(keys, [modelId]).has(modelId);
}

function readAllVisibilityRows() {
  return getDbInstance()
    .prepare(
      "SELECT namespace, key, value FROM key_value WHERE namespace IN ('modelCompatOverrides', 'customModels')"
    )
    .all() as Array<{ namespace: string; key: string; value: string | null }>;
}

/**
 * Get a map of provider ID → set of hidden model IDs from all modelCompatOverrides
 * and customModels. Used by auto-combo candidate building to skip user-hidden models.
 * Single bulk DB query — not N+1 per model.
 */
export function getHiddenModelsByProvider(): Map<string, Set<string>> {
  return buildHiddenModelsMap(readAllVisibilityRows());
}

/**
 * {@link getHiddenModelsByProvider} without discovery defaults (`defaultHidden`):
 * only operator choices. Cross-provider checks (e.g. an OpenAI hide suppressing a
 * Codex-native listing, #11300) must not inherit another provider's default.
 */
export function getExplicitHiddenModelsByProvider(): Map<string, Set<string>> {
  return buildHiddenModelsMap(readAllVisibilityRows(), { excludeDefaultHidden: true });
}

function readVisibilityRowsForKeys(keys: readonly string[]) {
  if (keys.length === 0) return [];
  const db = getDbInstance();
  const placeholders = keys.map(() => "?").join(", ");
  return db
    .prepare(
      `SELECT namespace, key, value FROM key_value WHERE namespace IN ('modelCompatOverrides', 'customModels') AND key IN (${placeholders})`
    )
    .all(...keys) as Array<{ namespace: string; key: string; value: string | null }>;
}

/**
 * Hidden-model set for a single provider key — same semantics as
 * {@link getHiddenModelsByProvider} (vendor-qualified ids also index their bare
 * tail), but reads only that provider's two rows. Pair with `isHiddenModelMatch`.
 */
export function getHiddenModelSetForProvider(providerId: string): Set<string> {
  if (!providerId) return new Set();
  const keys = getProviderStorageKeysRequestedFirst(providerId);
  if (keys.length === 0) return new Set();
  return resolveProviderHiddenSet(
    buildHiddenModelsMap(readVisibilityRowsForKeys(keys)),
    providerId
  );
}

/**
 * Build a reusable O(1) hidden-model checker for a single provider from ONE
 * SQLite query across all of its storage keys. Shares exact semantics with
 * {@link isTargetProviderModelHidden} so batch callers (e.g. combo builder)
 * avoid O(M) repeated DB scans.
 */
export function createProviderHiddenModelChecker(providerId: string): (modelId: string) => boolean {
  if (!providerId) return () => false;
  const keys = getProviderStorageKeysRequestedFirst(providerId);
  if (keys.length === 0) return () => false;
  const rows = readVisibilityRowsForKeys(keys);
  const hiddenSet = resolveProviderHiddenSet(buildHiddenModelsMap(rows), providerId);
  return (modelId: string) => isHiddenModelMatch(hiddenSet, modelId);
}

/**
 * Unified cross-key visibility check shared by `modelAliasResolver` and
 * `apiKeys.isModelAllowedForKey`: delegates directly to the unified 5-step
 * `isHiddenModelMatch` precedence (exact explicit, vendor-slug bridging,
 * `#7364` case-insensitive custom-row fallback, exact-only discovery defaults).
 */
export function isTargetProviderModelHidden(providerId: string, modelId: string): boolean {
  return createProviderHiddenModelChecker(providerId)(modelId);
}

/** One provider key's visibility (model id → isHidden), discovery defaults, and explicit custom ids. */
type ProviderVisibility = {
  visibility: Map<string, boolean>;
  defaultHiddenIds: Set<string>;
  customIds: Set<string>;
};

function recordVisibilityEntry(
  state: ProviderVisibility,
  entry: unknown,
  isCustomNamespace: boolean
) {
  if (!entry || typeof entry !== "object") return;
  const { id, isHidden, defaultHidden } = entry as {
    id?: unknown;
    isHidden?: unknown;
    defaultHidden?: unknown;
  };
  if (typeof id !== "string" || id.length === 0) return;
  if (isCustomNamespace) {
    if (!Object.prototype.hasOwnProperty.call(entry, "isHidden")) return;
  } else if (typeof isHidden !== "boolean") {
    return;
  }
  const hidden = Boolean(isHidden);
  const isDefaultHidden = hidden && defaultHidden === true;
  state.visibility.set(id, hidden);
  // The winning entry decides provenance: an explicit flag clears a default.
  if (isDefaultHidden) {
    state.defaultHiddenIds.add(id);
    if (isCustomNamespace) state.customIds.delete(id);
  } else {
    state.defaultHiddenIds.delete(id);
    if (isCustomNamespace) state.customIds.add(id);
  }
}

function buildHiddenModelsMap(
  rows: Array<{ namespace: string; key: string; value: string | null }>,
  options?: { excludeDefaultHidden?: boolean }
): Map<string, Set<string>> {
  const stateByProvider = new Map<string, ProviderVisibility>();

  // customModels is walked last, so its row wins over a compat entry for the same id.
  for (const namespace of ["modelCompatOverrides", "customModels"]) {
    const isCustomNamespace = namespace === "customModels";
    for (const row of rows) {
      if (row.namespace !== namespace || !row.value) continue;
      try {
        const parsed = JSON.parse(row.value);
        if (!Array.isArray(parsed)) continue;
        let state = stateByProvider.get(row.key);
        if (!state) {
          state = { visibility: new Map(), defaultHiddenIds: new Set(), customIds: new Set() };
          stateByProvider.set(row.key, state);
        }
        for (const entry of parsed) recordVisibilityEntry(state, entry, isCustomNamespace);
      } catch {
        // Skip malformed entries
      }
    }
  }

  // Vendor-qualified ids (`anthropic/claude-fable-5`, as passthrough aggregators like
  // Kilo Code list them) also index their bare tail, so alias-backed rows keyed on the
  // stripped slug (`kc/claude-fable-5`) honor the same hidden flag. Discovery
  // defaults match exactly only (or are dropped with `excludeDefaultHidden`).
  return new Map(
    [...stateByProvider].flatMap(([providerId, { visibility, defaultHiddenIds, customIds }]) => {
      if (options?.excludeDefaultHidden) {
        for (const modelId of defaultHiddenIds) visibility.delete(modelId);
        defaultHiddenIds.clear();
      }
      const customLower = new Map<string, boolean>();
      for (const id of customIds) {
        const val = visibility.get(id);
        if (val === undefined || defaultHiddenIds.has(id)) continue;
        const lower = id.toLowerCase();
        if (!val || customLower.get(lower) !== false) customLower.set(lower, val);
      }
      const hiddenModels = buildHiddenModelSet(visibility, {
        ...(defaultHiddenIds.size > 0 ? { exactOnlyIds: defaultHiddenIds } : {}),
        ...(customLower.size > 0 ? { customLower } : {}),
        ...(customIds.size > 0 ? { customIds } : {}),
      });
      return hiddenModels.size > 0 ||
        hasExplicitVisibleEntries(hiddenModels) ||
        hasCustomLowerEntries(hiddenModels)
        ? [[providerId, hiddenModels] as const]
        : [];
    })
  );
}

/**
 * Persist the hidden flag for a model. Stores the override on the custom-model
 * row when one exists, otherwise on the compat-override list. Both directions are
 * persisted explicitly: `hidden = false` records `isHidden: false` (creating the
 * override entry when needed) so the vendor-slug bridge in `buildHiddenModelSet` /
 * `isHiddenModelMatch` treats the id as explicitly visible instead of re-hiding it
 * through a hidden bare tail or vendor-qualified sibling.
 */
export function setModelIsHidden(providerId: string, modelId: string, hidden: boolean): void {
  const customRow = getCustomModelRow(providerId, modelId);
  if (customRow) {
    updateCustomModel(providerId, modelId, { isHidden: hidden });
    return;
  }

  const list = readCompatList(providerId);
  const idx = list.findIndex((e) => e.id === modelId);
  const prev = idx >= 0 ? list[idx] : { id: modelId };
  const next: ModelCompatOverride = { ...prev, id: modelId, isHidden: hidden };
  delete next.defaultHidden;
  if (idx >= 0) list[idx] = next;
  else list.push(next);
  writeCompatList(providerId, list);
}

export function getModelUpstreamExtraHeaders(
  providerId: string,
  modelId: string,
  sourceFormat?: string | null
): Record<string, string> {
  return resolveModelUpstreamExtraHeadersAcrossKeys(providerId, modelId, sourceFormat);
}
