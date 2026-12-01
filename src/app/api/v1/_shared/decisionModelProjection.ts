/**
 * Decision models projected from active connections (#39).
 *
 * The unified catalog cannot surface these by itself: Google's `/v1beta/models` sync never
 * lists `gemini-decision-1`, TypeSafe has no chat registry entry, and the catalog drops
 * decisions-only models from its chat sources (provider policy). A row is projected only
 * when the caller could actually be served: an active connection of the provider (or, for
 * Gemini, the `GEMINI_API_KEY` env key) inside the API key's connection scope, the provider
 * not blocked, the model not hidden / excluded by the connections / outside the exposure
 * list, and the model allowed for the key. Reads no credential and calls no upstream.
 * `filterDecisionRowsToScope` applies the same serving-connection rule to every catalog row.
 */
import { GEMINI_DECISION_MODEL_ID } from "@omniroute/open-sse/config/decisionsProviders.ts";
import {
  TYPESAFE_SYSTEMONE_ADVERTISED_MODELS,
  TYPESAFE_SYSTEMONE_PROVIDER_ID,
} from "@omniroute/open-sse/config/systemOneRegistry.ts";
import { hasEligibleConnectionForModel } from "@/domain/connectionModelRules";
import { isModelAllowedForKey } from "@/lib/db/apiKeys";
import { getModelIsHidden } from "@/lib/db/models";
import { createLazyConnectionView } from "@/lib/db/providers/lazyConnectionView";
import { getCachedRawProviderConnections } from "@/lib/db/readCache";
import { getSettings } from "@/lib/db/settings";
import { GEMINI_ENV_CONNECTION_ID, readGeminiEnvApiKey } from "@/lib/providers/gemini";
import type { ApiKeyMetadata } from "@/shared/utils/apiKeyPolicy";
import { isModelExposureAllowed } from "@/shared/utils/modelExposureList";
import { normalizeBlockedProviderSet } from "@/shared/utils/noAuthProviders";

type CatalogRow = Record<string, unknown>;
type ConnectionView = ReturnType<typeof createLazyConnectionView>;
type ProjectionContext = {
  apiKey: string | null;
  apiKeyInfo: ApiKeyMetadata | null;
  settings: Record<string, unknown>;
  connections: ConnectionView[];
};

export type DecisionApiFormat = "systemone" | "gemini-decisions";

type ProjectedDecisionModel = {
  provider: string;
  model: string;
  apiFormat: DecisionApiFormat;
  /** Synthetic connection id of a process-env fallback key, if the provider has one. */
  envConnectionId?: string;
};

export const PROJECTED_DECISION_MODELS: readonly ProjectedDecisionModel[] = [
  {
    provider: "gemini",
    model: GEMINI_DECISION_MODEL_ID,
    apiFormat: "gemini-decisions",
    envConnectionId: GEMINI_ENV_CONNECTION_ID,
  },
  ...TYPESAFE_SYSTEMONE_ADVERTISED_MODELS.map((model) => ({
    provider: TYPESAFE_SYSTEMONE_PROVIDER_ID,
    model,
    apiFormat: "systemone" as const,
  })),
];

export function projectedDecisionRow(entry: ProjectedDecisionModel): CatalogRow {
  return {
    id: `${entry.provider}/${entry.model}`,
    object: "model",
    owned_by: entry.provider,
    root: entry.model,
    type: "decisions",
    api_format: entry.apiFormat,
    supported_endpoints: ["decisions"],
    capabilities: { decision: true },
    pricing: null,
  };
}

/** The key's connection allowlist; quota-exclusive keys list only their qtSd/* models. */
function scopedAllowlist(apiKeyInfo: ApiKeyMetadata | null): string[] | null {
  return apiKeyInfo?.allowedConnections?.length ? apiKeyInfo.allowedConnections : null;
}

/** An active connection of `provider` inside `allowed` (`null` = any) serves `model`. */
function isServedInScope(
  provider: string,
  model: string,
  connections: readonly ConnectionView[],
  allowed: readonly string[] | null
): boolean {
  const inScope = (id: string) => !allowed || allowed.includes(id);
  const scoped = connections.filter(
    (connection) => connection.provider === provider && inScope(connection.id)
  );
  if (hasEligibleConnectionForModel(scoped, model, provider)) return true;
  // Like credential selection, the env key is a fallback only when no in-scope connection
  // is active, and a connection-scoped key must list its synthetic id explicitly.
  const envEntry = PROJECTED_DECISION_MODELS.find((entry) => entry.provider === provider);
  const envConnectionId = envEntry?.envConnectionId;
  return Boolean(
    envConnectionId && scoped.length === 0 && inScope(envConnectionId) && readGeminiEnvApiKey()
  );
}

function hasServingConnection(entry: ProjectedDecisionModel, context: ProjectionContext): boolean {
  const allowed = scopedAllowlist(context.apiKeyInfo);
  return isServedInScope(entry.provider, entry.model, context.connections, allowed);
}

/** The upstream model of a catalog row: its `root`, else its id without the owner prefix. */
function catalogRowModel(row: CatalogRow, provider: string): string {
  if (typeof row.root === "string" && row.root) return row.root;
  const id = String(row.id ?? "");
  return id.startsWith(`${provider}/`) ? id.slice(provider.length + 1) : id;
}

/**
 * Keeps the catalog rows (unified or projected) an active connection inside the key's
 * connection scope can serve; `null` = unrestricted, `[]` = nothing.
 */
export async function filterDecisionRowsToScope<T extends CatalogRow>(
  rows: readonly T[],
  allowedConnections: readonly string[] | null
): Promise<T[]> {
  if (allowedConnections === null) return [...rows];
  if (allowedConnections.length === 0) return [];
  const connections = await loadActiveConnections();
  return rows.filter((row) => {
    const provider = typeof row.owned_by === "string" ? row.owned_by : "";
    const model = catalogRowModel(row, provider);
    return isServedInScope(provider, model, connections, allowedConnections);
  });
}

function isVisible(entry: ProjectedDecisionModel, context: ProjectionContext): boolean {
  const blocked = normalizeBlockedProviderSet(context.settings.blockedProviders);
  if (blocked.has(entry.provider)) return false;
  if (getModelIsHidden(entry.provider, entry.model)) return false;
  return isModelExposureAllowed(entry.provider, entry.model, context.settings);
}

async function isAllowedForKey(
  entry: ProjectedDecisionModel,
  context: ProjectionContext
): Promise<boolean> {
  // Env master keys carry no metadata row and are not scoped (same rule as the catalog).
  if (!context.apiKey || !context.apiKeyInfo) return true;
  // Only the qualified id, exactly as the POST routes authorize it: the bare id would slip
  // past provider-wide deny patterns such as `gemini/*`.
  return isModelAllowedForKey(context.apiKey, `${entry.provider}/${entry.model}`);
}

async function loadActiveConnections(): Promise<ConnectionView[]> {
  try {
    const rows = await getCachedRawProviderConnections();
    return rows
      .map((row) => createLazyConnectionView(row as Record<string, unknown>))
      .filter((connection) => connection.isActive !== false && connection.id.length > 0);
  } catch {
    return [];
  }
}

/** Decision rows the caller could be served right now (see the module comment). */
export async function getProjectedDecisionRows(
  apiKey: string | null,
  apiKeyInfo: ApiKeyMetadata | null
): Promise<CatalogRow[]> {
  if (apiKeyInfo?.allowedQuotas?.length) return [];
  const settings = ((await getSettings().catch(() => ({}))) ?? {}) as Record<string, unknown>;
  const context: ProjectionContext = {
    apiKey,
    apiKeyInfo,
    settings,
    connections: await loadActiveConnections(),
  };
  const rows: CatalogRow[] = [];
  for (const entry of PROJECTED_DECISION_MODELS) {
    if (!hasServingConnection(entry, context) || !isVisible(entry, context)) continue;
    if (await isAllowedForKey(entry, context)) rows.push(projectedDecisionRow(entry));
  }
  return rows;
}
