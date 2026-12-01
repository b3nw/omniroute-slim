import { SAFE_OUTBOUND_FETCH_PRESETS, safeOutboundFetch } from "@/shared/network/safeOutboundFetch";
import { getProviderOutboundGuard } from "@/shared/network/outboundUrlGuardPolicy";
import {
  getAntigravityModelsDiscoveryUrls,
  getAntigravityFetchAvailableModelsUrls,
} from "@omniroute/open-sse/config/antigravityUpstream.ts";
import { getAntigravityContentHeaders } from "@omniroute/open-sse/services/antigravityHeaders.ts";
import { resolveAntigravityClientVersion } from "@omniroute/open-sse/services/antigravityClientProfile.ts";
import {
  getClientVisibleAntigravityModelName,
  isDiscoverableAntigravityModelId,
  toClientAntigravityModelId,
} from "@omniroute/open-sse/config/antigravityModelAliases.ts";
import {
  getClientVisibleAgyModelName,
  isDiscoverableAgyModelId,
} from "@omniroute/open-sse/config/agyModels.ts";
import { normalizeAntigravityClientProfile } from "@/shared/constants/antigravityClientProfile";
import { ensureAntigravityProjectAssigned } from "@omniroute/open-sse/services/antigravityProjectBootstrap.ts";
import { persistDiscoveredAntigravityProjectId } from "@omniroute/open-sse/services/antigravityProjectPersist.ts";
import { hasPayloadPaidEvidence } from "@/shared/utils/payloadFreeEvidence";
import { asRecord, toNonEmptyString } from "./helpers";

const antigravityDiscoveryInflight = new Map<
  string,
  Promise<Array<{ id: string; name: string }>>
>();

type AntigravityDiscoveryModel = {
  id: string;
  name: string;
  isInternal?: boolean;
  /** Token window advertised by the upstream discovery payload, when present. */
  inputTokenLimit?: number;
  outputTokenLimit?: number;
};

/**
 * Forward discovery-advertised token windows when the upstream payload carries
 * them. Field names are probed defensively (payload shape is not contractual);
 * absent/non-numeric fields yield no entry, so nothing downstream changes.
 */
function extractDiscoveryTokenLimits(item: Record<string, unknown>): {
  inputTokenLimit?: number;
  outputTokenLimit?: number;
} {
  const limits: { inputTokenLimit?: number; outputTokenLimit?: number } = {};
  const input = item.inputTokenLimit ?? item.contextWindow;
  if (typeof input === "number" && Number.isFinite(input) && input > 0) {
    limits.inputTokenLimit = input;
  }
  const output = item.outputTokenLimit ?? item.maxOutputTokens;
  if (typeof output === "number" && Number.isFinite(output) && output > 0) {
    limits.outputTokenLimit = output;
  }
  return limits;
}

export function normalizeAntigravityModelsResponse(data: unknown): AntigravityDiscoveryModel[] {
  const payload = asRecord(data).models;

  if (Array.isArray(payload)) {
    return payload
      .map((value) => {
        const item = asRecord(value);
        const id =
          toNonEmptyString(item.id) ||
          toNonEmptyString(item.name) ||
          toNonEmptyString(item.model) ||
          "";
        const name =
          typeof item.displayName === "string"
            ? item.displayName
            : typeof item.name === "string"
              ? item.name
              : id;
        return id
          ? {
              id,
              name,
              ...extractDiscoveryTokenLimits(item),
              ...(item.isInternal === true ? { isInternal: true } : {}),
            }
          : null;
      })
      .filter((value): value is AntigravityDiscoveryModel => Boolean(value));
  }

  const modelsById = asRecord(payload);
  return Object.entries(modelsById)
    .map(([rawId, value]) => {
      const id = rawId.trim();
      const item = asRecord(value);
      const name =
        typeof item.displayName === "string"
          ? item.displayName
          : typeof item.name === "string"
            ? item.name
            : id;
      return id
        ? {
            id,
            name,
            ...extractDiscoveryTokenLimits(item),
            ...(item.isInternal === true ? { isInternal: true } : {}),
          }
        : null;
    })
    .filter((value): value is AntigravityDiscoveryModel => Boolean(value));
}

export function filterUserCallableAntigravityModels(
  models: AntigravityDiscoveryModel[],
  provider: "antigravity" | "agy" = "antigravity"
) {
  return models.filter(
    (model) =>
      model.isInternal !== true &&
      (provider === "agy"
        ? isDiscoverableAgyModelId(model.id)
        : isDiscoverableAntigravityModelId(model.id))
  );
}

export function mapAntigravityModelForClient(
  model: { id: string; name: string; inputTokenLimit?: number; outputTokenLimit?: number },
  provider: "antigravity" | "agy" = "antigravity"
): {
  id: string;
  name: string;
  inputTokenLimit?: number;
  outputTokenLimit?: number;
} {
  const clientId = toClientAntigravityModelId(model.id);
  return {
    id: clientId,
    name:
      provider === "agy"
        ? getClientVisibleAgyModelName(clientId, model.name)
        : getClientVisibleAntigravityModelName(clientId, model.name),
    ...(typeof model.inputTokenLimit === "number"
      ? { inputTokenLimit: model.inputTokenLimit }
      : {}),
    ...(typeof model.outputTokenLimit === "number"
      ? { outputTokenLimit: model.outputTokenLimit }
      : {}),
  };
}

export async function fetchAntigravityDiscoveryModelsCached(
  accessToken: string,
  connectionId: string,
  proxy: unknown,
  providerSpecificData?: unknown,
  provider: "antigravity" | "agy" = "antigravity"
): Promise<
  Array<{ id: string; name: string; inputTokenLimit?: number; outputTokenLimit?: number }>
> {
  const profile = normalizeAntigravityClientProfile(asRecord(providerSpecificData).clientProfile);
  const cacheKey = `${provider}:${connectionId}:${accessToken.substring(0, 16)}:${profile}`;
  const inflight = antigravityDiscoveryInflight.get(cacheKey);
  if (inflight) return inflight;

  const promise = (async () => {
    await resolveAntigravityClientVersion(profile);
    const discovered = await ensureAntigravityProjectAssigned(accessToken, fetch, profile);
    if (discovered) {
      // #8491: persist the recovered id so it survives the next token refresh
      // or process restart instead of being silently rediscovered every time.
      await persistDiscoveredAntigravityProjectId(
        connectionId,
        discovered,
        asRecord(providerSpecificData)
      );
    }

    for (const discoveryUrl of [
      ...getAntigravityFetchAvailableModelsUrls(),
      ...getAntigravityModelsDiscoveryUrls(),
    ]) {
      try {
        const response = await safeOutboundFetch(discoveryUrl, {
          ...SAFE_OUTBOUND_FETCH_PRESETS.modelsDiscovery,
          guard: getProviderOutboundGuard(),
          proxyConfig: proxy,
          method: "POST",
          headers: getAntigravityContentHeaders(profile, accessToken),
          body: JSON.stringify({}),
        });

        if (!response.ok) {
          const errorText = await response.text();
          console.warn(
            `[models] ${provider} discovery failed at ${discoveryUrl} (${response.status}): ${errorText}`
          );
          continue;
        }

        const models = filterUserCallableAntigravityModels(
          normalizeAntigravityModelsResponse(await response.json()),
          provider
        ).map((model) => mapAntigravityModelForClient(model, provider));
        if (models.length > 0) {
          return models;
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.warn(`[models] ${provider} discovery threw for ${discoveryUrl}: ${message}`);
      }
    }

    return [];
  })().finally(() => {
    antigravityDiscoveryInflight.delete(cacheKey);
  });

  antigravityDiscoveryInflight.set(cacheKey, promise);
  return promise;
}

export function extractObjectArrayField(data: unknown, keys: readonly string[]): unknown[] | null {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const record = data as Record<string, unknown>;
  for (const key of keys) {
    if (Array.isArray(record[key])) return record[key] as unknown[];
  }
  return null;
}

export function extractModelArrayOrNull(
  data: unknown,
  keys: readonly string[] = ["data", "models"]
): unknown[] | null {
  if (Array.isArray(data)) return data;
  return extractObjectArrayField(data, keys);
}

export function hasRecordStringField(item: unknown, fields: readonly string[]): boolean {
  if (!item || typeof item !== "object" || Array.isArray(item)) return false;
  const record = item as Record<string, unknown>;
  return fields.some((field) => toNonEmptyString(record[field]) !== null);
}

/**
 * Unified row-level upstream catalog validation contract:
 *  1. `rawItems === null` -> malformed envelope (`null`).
 *  2. `rawItems.length === 0` -> genuinely empty list (`[]`).
 *  3. `rawItems.length > 0` with at least one raw model id -> valid (`parsedItems`,
 *     including `[]` when every valid row was intentionally dropped by domain filters).
 *  4. `rawItems.length > 0` with zero recognizable model ids (e.g. `[{ error: "..." }]`,
 *     `[{}]`, `["bad"]`) -> malformed payload (`null`).
 */
export function finalizeDiscoveredModelArrayOrNull<T>(
  rawItems: unknown[] | null,
  parsedItems: T[],
  hasRawModelId: (item: unknown) => boolean
): T[] | null {
  if (rawItems === null) return null;
  if (rawItems.length === 0) return parsedItems;
  return rawItems.some(hasRawModelId) ? parsedItems : null;
}

export function normalizeDataRobotCatalogOrNull(
  data: unknown
): Array<{ id: string; name: string }> | null {
  const items = extractModelArrayOrNull(data, ["data"]);
  if (items === null) return null;

  const mapped = items
    .map((value) => {
      const item = asRecord(value);
      const model =
        toNonEmptyString(item.model) || toNonEmptyString(item.id) || toNonEmptyString(item.name);
      if (!model) return null;
      if (item.isActive === false) return null;
      const name = toNonEmptyString(item.label) || toNonEmptyString(item.displayName) || model;
      return { id: model, name };
    })
    .filter((value): value is { id: string; name: string } => Boolean(value));

  return finalizeDiscoveredModelArrayOrNull(items, mapped, (item) =>
    hasRecordStringField(item, ["model", "id", "name"])
  );
}

export function normalizeDataRobotCatalogResponse(
  data: unknown
): Array<{ id: string; name: string }> {
  return normalizeDataRobotCatalogOrNull(data) ?? [];
}

// #17121/#17028: preserve SiliconFlow live evidence and other providers' paid vetoes
// through discovery. Project only the fields consumed by payloadFreeEvidence.
function pickPricingEvidence(item: Record<string, unknown>): Record<string, unknown> {
  const picked: Record<string, unknown> = {};
  for (const key of ["pricing", "isFree", "is_free", "free", "tags"] as const) {
    if (item[key] !== undefined && item[key] !== null) picked[key] = item[key];
  }
  return picked;
}

export function normalizeOpenAiLikeModelsOrNull(
  data: unknown,
  fallbackOwner: string
): Array<{ id: string; name: string; owned_by: string }> | null {
  const items = extractModelArrayOrNull(data, ["data", "models"]);
  if (items === null) return null;

  const mapped = items
    .map((value) => {
      const item = asRecord(value);
      const id =
        toNonEmptyString(item.id) || toNonEmptyString(item.model) || toNonEmptyString(item.name);
      if (!id) return null;
      const name =
        toNonEmptyString(item.display_name) ||
        toNonEmptyString(item.displayName) ||
        toNonEmptyString(item.name) ||
        id;
      const ownedBy =
        toNonEmptyString(item.owned_by) || toNonEmptyString(item.provider) || fallbackOwner;
      return {
        ...(fallbackOwner === "siliconflow" || hasPayloadPaidEvidence(item)
          ? pickPricingEvidence(item)
          : {}),
        id,
        name,
        owned_by: ownedBy,
      };
    })
    .filter((value): value is { id: string; name: string; owned_by: string } => Boolean(value));

  return finalizeDiscoveredModelArrayOrNull(items, mapped, (item) =>
    hasRecordStringField(item, ["id", "model", "name"])
  );
}

export function normalizeOpenAiLikeModelsResponse(
  data: unknown,
  fallbackOwner: string
): Array<{ id: string; name: string; owned_by: string }> {
  return normalizeOpenAiLikeModelsOrNull(data, fallbackOwner) ?? [];
}

export function normalizeSapModelsOrNull(
  data: unknown
): Array<{ id: string; name: string; owned_by: string }> | null {
  const items = extractModelArrayOrNull(data, ["resources"]);
  if (items === null) return null;

  const mapped = items
    .map((value) => {
      const item = asRecord(value);
      const id =
        toNonEmptyString(item.model) || toNonEmptyString(item.id) || toNonEmptyString(item.name);
      if (!id) return null;
      const name =
        toNonEmptyString(item.displayName) ||
        toNonEmptyString(item.display_name) ||
        toNonEmptyString(item.name) ||
        id;
      const ownedBy = toNonEmptyString(item.provider) || "sap";
      return { id, name, owned_by: ownedBy };
    })
    .filter((value): value is { id: string; name: string; owned_by: string } => Boolean(value));

  return finalizeDiscoveredModelArrayOrNull(items, mapped, (item) =>
    hasRecordStringField(item, ["model", "id", "name"])
  );
}

export function normalizeSapModelsResponse(
  data: unknown
): Array<{ id: string; name: string; owned_by: string }> {
  return normalizeSapModelsOrNull(data) ?? [];
}

export function normalizeAzureModelsOrNull(
  data: unknown,
  fallbackOwner = "azure-ai"
): Array<{ id: string; name: string; owned_by: string }> | null {
  const items = extractModelArrayOrNull(data, ["data", "models", "value", "deployments"]);
  if (items === null) return null;

  const mapped = items
    .map((value) => {
      const item = asRecord(value);
      const id =
        toNonEmptyString(item.id) ||
        toNonEmptyString(item.deployment_name) ||
        toNonEmptyString(item.deploymentName) ||
        toNonEmptyString(item.name) ||
        toNonEmptyString(item.model);
      if (!id) return null;
      const name =
        toNonEmptyString(item.display_name) ||
        toNonEmptyString(item.displayName) ||
        toNonEmptyString(item.name) ||
        id;
      const ownedBy =
        toNonEmptyString(item.owned_by) || toNonEmptyString(item.provider) || fallbackOwner;
      return { id, name, owned_by: ownedBy };
    })
    .filter((value): value is { id: string; name: string; owned_by: string } => Boolean(value));

  return finalizeDiscoveredModelArrayOrNull(items, mapped, (item) =>
    hasRecordStringField(item, ["id", "deployment_name", "deploymentName", "name", "model"])
  );
}

export function normalizeAzureModelsResponse(
  data: unknown,
  fallbackOwner = "azure-ai"
): Array<{ id: string; name: string; owned_by: string }> {
  return normalizeAzureModelsOrNull(data, fallbackOwner) ?? [];
}
