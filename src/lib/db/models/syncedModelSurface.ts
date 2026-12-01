/**
 * Surface filter for request-time provider inference from synced catalogs.
 *
 * Self-hosted catalogs keep `["embeddings"]` / `["images"]` models (#11088), so a
 * bare model id must only infer a provider whose synced entry serves the request
 * surface. Untagged (legacy) rows stay compatible with every surface.
 *
 * Leaf module: db/models.ts and models/activeSyncedCatalog.ts depend on it, so it must
 * never depend on either of them.
 */
import {
  isModelSupportedOnSurface,
  type ModelSurface,
} from "@omniroute/open-sse/services/modelEndpointPolicy.ts";
import { isRetiredGitHubCopilotModelId } from "@omniroute/open-sse/config/providers/registry/github/retiredModels.ts";
import { ollamaLatestAlias } from "@/lib/providerModels/localModelCandidates";
import { getDbInstance } from "../core";

const MATCHED_MODEL_ID_EXPR = `COALESCE(
           json_extract(synced_model.value, '$.id'),
           json_extract(synced_model.value, '$.name'),
           json_extract(synced_model.value, '$.model')
         )`;

const ACTIVE_SYNCED_MODEL_ROWS_FROM = `SELECT DISTINCT pc.provider AS provider,
         ${MATCHED_MODEL_ID_EXPR} AS matched_model_id,
         json_extract(synced_model.value, '$.supportedEndpoints') AS supported_endpoints
       FROM provider_connections pc
       JOIN key_value kv
         ON kv.namespace = 'syncedAvailableModels'
        AND kv.key = pc.provider || ':' || pc.id
       JOIN json_each(CASE WHEN json_valid(kv.value) THEN kv.value ELSE '[]' END) synced_model`;

/** One row per (provider, matched id, supportedEndpoints) of an exact id match. */
export const ACTIVE_SYNCED_MODEL_PROVIDERS_SQL = `${ACTIVE_SYNCED_MODEL_ROWS_FROM}
       WHERE pc.is_active = 1 AND ${MATCHED_MODEL_ID_EXPR} = ?`;

/** The exact id, plus an Ollama host's implicit `:latest` alias of it, in one scan. */
export const ACTIVE_SYNCED_MODEL_PROVIDERS_WITH_OLLAMA_ALIAS_SQL = `${ACTIVE_SYNCED_MODEL_ROWS_FROM}
       WHERE pc.is_active = 1
         AND (${MATCHED_MODEL_ID_EXPR} = ?
           OR (pc.provider IN ('ollama-local', 'ollama') AND ${MATCHED_MODEL_ID_EXPR} = ?))`;

export type SyncedModelProviderRow = {
  provider?: unknown;
  matched_model_id?: unknown;
  supported_endpoints?: unknown;
};

export function parseSupportedEndpoints(value: unknown): string[] | undefined {
  if (typeof value !== "string") return undefined;
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed)
      ? parsed.filter((endpoint): endpoint is string => typeof endpoint === "string")
      : undefined;
  } catch {
    return undefined;
  }
}

export type SyncedModelMatch = { id: string; row: SyncedModelProviderRow };

/** Exact rows for `modelId`, plus Ollama rows for its implicit `:latest` alias (one query). */
export function readSyncedModelRows(modelId: string): SyncedModelMatch[] {
  const alias = ollamaLatestAlias(modelId);
  const db = getDbInstance();
  const rows = (
    alias === null
      ? db.prepare(ACTIVE_SYNCED_MODEL_PROVIDERS_SQL).all(modelId)
      : db.prepare(ACTIVE_SYNCED_MODEL_PROVIDERS_WITH_OLLAMA_ALIAS_SQL).all(modelId, alias)
  ) as SyncedModelProviderRow[];
  return rows.map((row) => ({
    id:
      typeof row.matched_model_id === "string" && row.matched_model_id
        ? row.matched_model_id
        : modelId,
    row,
  }));
}

export type ActiveSyncedModelSurfaceProviders = {
  chatProviders: string[];
  nonChatProviders: string[];
};

/**
 * One pass over the active synced rows for `modelId` (and an Ollama `:latest` alias):
 * providers serving it on chat, and providers carrying it ONLY on non-chat surfaces
 * (e.g. an Ollama `["embeddings"]` model). Retired GitHub Copilot rows are skipped.
 */
export function getActiveSyncedModelSurfaceProviders(
  modelId: string
): ActiveSyncedModelSurfaceProviders {
  if (!modelId) return { chatProviders: [], nonChatProviders: [] };
  const chatProviders = new Set<string>();
  const nonChatProviders = new Set<string>();
  for (const { id, row } of readSyncedModelRows(modelId)) {
    const provider = row.provider;
    if (typeof provider !== "string" || provider.length === 0) continue;
    if (isRetiredGitHubCopilotModelId(provider, id)) continue;
    const supportedEndpoints = parseSupportedEndpoints(row.supported_endpoints);
    const servesChat = isModelSupportedOnSurface(provider, { id, supportedEndpoints }, "chat");
    (servesChat ? chatProviders : nonChatProviders).add(provider);
  }
  return {
    chatProviders: [...chatProviders],
    nonChatProviders: [...nonChatProviders].filter((p) => !chatProviders.has(p)),
  };
}

/**
 * Distinct active providers whose synced entry for `modelId` (or an Ollama host's
 * `:latest` alias of it) serves `surface`.
 */
export function getActiveSyncedProvidersForSurface(
  modelId: string,
  surface: ModelSurface = "chat"
): string[] {
  if (!modelId) return [];
  const providers = new Set<string>();
  for (const { id, row } of readSyncedModelRows(modelId)) {
    const provider = row.provider;
    if (typeof provider !== "string" || provider.length === 0) continue;
    const supportedEndpoints = parseSupportedEndpoints(row.supported_endpoints);
    if (isModelSupportedOnSurface(provider, { id, supportedEndpoints }, surface)) {
      providers.add(provider);
    }
  }
  return [...providers];
}
