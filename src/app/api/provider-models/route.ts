import {
  getCustomModels,
  getAllCustomModels,
  addCustomModel,
  addCustomModelWithDefaultHiddenSync,
  clearAllProviderModelsAcrossKeysSync,
  hasSyncedAvailableModelAcrossKeysSync,
  removeCustomModel,
  removeSyncedAvailableModel,
  setModelIsHiddenAcrossKeysSync,
  updateCustomModelAcrossKeys,
  getModelCompatOverrides,
  mergeModelCompatOverride,
  getHiddenModelsByProvider,
  type ModelCompatOverride,
  type ModelCompatPatch,
} from "@/lib/db/models";
import { getSettings } from "@/lib/db/settings";
import {
  builtInCatalogModelIds,
  getProviderStorageKeysRequestedFirst,
  isProviderDefaultHiddenModelsEnabled,
} from "@/lib/providerModels/defaultHiddenModels";
import {
  getModelContextOverrideRecord,
  listModelContextOverrides,
  setModelContextOverride,
  removeModelContextOverride,
} from "@/lib/db/modelContextOverrides";
import {
  deleteManagedAvailableModelAliases,
  getManagedAvailableModelStoragePrefixes,
  syncManagedAvailableModelAliases,
} from "@/lib/providerModels/managedAvailableModels";
import {
  AI_PROVIDERS,
  isOpenAICompatibleProvider,
  isAnthropicCompatibleProvider,
  resolveProviderId,
} from "@/shared/constants/providers";
import { isAuthenticated } from "@/shared/utils/apiAuth";
export const dynamic = "force-dynamic";
import { providerModelMutationSchema } from "@/shared/validation/schemas";
import { isValidationFailure, validateBody } from "@/shared/validation/helpers";

function normalizeRequestedModelIds(
  searchParams: URLSearchParams,
  body: Record<string, unknown>
): string[] {
  const bodyModelIds = Array.isArray(body.modelIds)
    ? body.modelIds
        .filter((value): value is string => typeof value === "string")
        .map((value) => value.trim())
        .filter(Boolean)
    : [];
  const singleModelId = searchParams.get("modelId") || searchParams.get("model");
  const allModelIds = [...bodyModelIds, ...(singleModelId ? [singleModelId.trim()] : [])];
  return Array.from(new Set(allModelIds)).filter(Boolean);
}

/**
 * Custom models under every storage key, deduplicated by id (requested key wins),
 * each carrying its #4125 context-window override resolved across the same keys.
 */
async function collectProviderModelsAcrossKeys(provider: string) {
  const keys = getProviderStorageKeysRequestedFirst(provider);
  const byId = new Map<string, Record<string, unknown>>();
  for (const key of keys) {
    const rows = await getCustomModels(key);
    for (const model of (Array.isArray(rows) ? rows : []) as Array<Record<string, unknown>>) {
      const modelId = typeof model?.id === "string" ? model.id : null;
      if (!modelId || byId.has(modelId)) continue;
      const record = keys.map((k) => getModelContextOverrideRecord(k, modelId)).find(Boolean);
      byId.set(
        modelId,
        record
          ? {
              ...model,
              contextWindowOverride: record.realContext,
              contextWindowOverrideSource: record.source,
            }
          : model
      );
    }
  }
  return [...byId.values()];
}

/**
 * Compat overrides under every storage key, merged per id: the requested key wins
 * field by field, while visibility follows the effective lookup (an explicit
 * operator choice before a discovery default, `defaultHidden`), so a `kc` page
 * sees a hide stored under `kilocode` without losing its own compat flags.
 */
function collectCompatOverridesAcrossKeys(provider: string): ModelCompatOverride[] {
  const entriesById = new Map<string, ModelCompatOverride[]>();
  for (const key of getProviderStorageKeysRequestedFirst(provider)) {
    for (const entry of getModelCompatOverrides(key)) {
      entriesById.set(entry.id, [...(entriesById.get(entry.id) ?? []), entry]);
    }
  }
  return [...entriesById.values()].map((entries) => {
    const merged: ModelCompatOverride = Object.assign({}, ...[...entries].reverse());
    const flagged = entries.filter((entry) => typeof entry.isHidden === "boolean");
    const visibility = flagged.find((entry) => entry.defaultHidden !== true) ?? flagged[0];
    delete merged.defaultHidden;
    if (visibility) {
      merged.isHidden = visibility.isHidden;
      if (visibility.defaultHidden === true) merged.defaultHidden = true;
    }
    return merged;
  });
}

/**
 * Visibility may be stored under the canonical, alias or raw key (e.g. a
 * default-hidden flag under `kilocode` for a `kc` import): update every copy
 * atomically in one transaction. The explicit write also clears discovery-default
 * provenance.
 */
function setVisibilityAcrossKeys(provider: string, modelId: string, isHidden: boolean) {
  setModelIsHiddenAcrossKeysSync(provider, modelId, isHidden);
}

/**
 * GET /api/provider-models?provider=<id>
 * List custom models (all providers if no provider param)
 */
export async function GET(request) {
  try {
    // Require authentication for security
    if (!(await isAuthenticated(request))) {
      return Response.json(
        { error: { message: "Authentication required", type: "invalid_api_key" } },
        { status: 401 }
      );
    }

    const { searchParams } = new URL(request.url);
    const provider = searchParams.get("provider");

    // #4125: surface the manual/auto context-window override (Feature 5004 table) on
    // each custom-model row so the UI can show/edit it without a second round trip.
    // Rows and compat overrides span every storage key of the provider (kc ↔ kilocode).
    const modelsWithContextOverride = provider
      ? await collectProviderModelsAcrossKeys(provider)
      : await getAllCustomModels();
    const modelCompatOverrides = provider ? collectCompatOverridesAcrossKeys(provider) : [];
    // #14337: every override of the provider, including catalog models that have no
    // customModels row, so the catalog-row editor can show and seed its value.
    const modelContextOverrides = provider
      ? listModelContextOverrides()
          .filter((record) => record.provider === provider)
          .map((record) => ({
            modelId: record.modelId,
            contextWindowOverride: record.realContext,
            contextWindowOverrideSource: record.source,
          }))
      : [];

    // #9203: surface the unified hidden-model map (customModels.isHidden +
    // modelCompatOverrides.isHidden) so the client can filter every model source
    // (system catalog, fallback, aliases, auto-fetched) — not just custom rows.
    const hiddenModelsByProvider: Record<string, string[]> = {};
    for (const [providerId, hiddenModelIds] of getHiddenModelsByProvider()) {
      if (hiddenModelIds.size > 0) {
        hiddenModelsByProvider[providerId] = [...hiddenModelIds];
      }
    }

    return Response.json({
      models: modelsWithContextOverride,
      modelCompatOverrides,
      modelContextOverrides,
      hiddenModelsByProvider,
    });
  } catch {
    return Response.json(
      { error: { message: "Failed to fetch provider models", type: "server_error" } },
      { status: 500 }
    );
  }
}

/**
 * Stores the manual context-window override sent at ADD time and echoes it on the
 * added model. Without an override the response body is unchanged.
 */
function withAddTimeContextOverride<T extends object>(
  provider: string,
  modelId: string,
  model: T,
  contextWindowOverride: number | null | undefined
) {
  if (contextWindowOverride == null) return { model };
  setModelContextOverride(provider, modelId, contextWindowOverride, "manual");
  return {
    model: { ...model, contextWindowOverride, contextWindowOverrideSource: "manual" as const },
  };
}

/**
 * POST /api/provider-models
 * Body: { provider, modelId, modelName?, contextWindowOverride? }
 */
export async function POST(request) {
  let rawBody;
  try {
    rawBody = await request.json();
  } catch {
    return Response.json(
      { error: { message: "Invalid JSON body", type: "validation_error" } },
      { status: 400 }
    );
  }

  try {
    // Require authentication for security
    if (!(await isAuthenticated(request))) {
      return Response.json(
        { error: { message: "Authentication required", type: "invalid_api_key" } },
        { status: 401 }
      );
    }

    const validation = validateBody(providerModelMutationSchema, rawBody);
    if (isValidationFailure(validation)) {
      return Response.json({ error: validation.error }, { status: 400 });
    }
    const {
      provider,
      modelId,
      modelName,
      source,
      apiFormat,
      supportedEndpoints,
      targetFormat,
      // #1294: persist the per-model token limits set in the add-model form.
      max_input_tokens: maxInputTokens,
      max_output_tokens: maxOutputTokens,
      // #1904: manual vision-capability override set in the add-model form.
      supportsVision,
      // #9820: optional video-generation job preset (job/poll path).
      generationConfig,
      isFree,
      // Manual context-window override set at ADD time — same Feature-5004 table
      // the PUT path (#4125) writes, so the chatCore guard sees the real window
      // from the first request instead of DEFAULT_LIMITS.default (128k).
      contextWindowOverride,
    } = validation.data;

    // Imported rows honor the provider default-hidden setting in ONE synchronous
    // SQLite transaction (deduplicating across storage keys and rolling back the
    // customModels insert atomically if the compat write fails).
    const isImported = source === "imported";
    if (!isImported) {
      const model = await addCustomModel(
        provider,
        modelId,
        modelName,
        source || "manual",
        apiFormat,
        supportedEndpoints,
        targetFormat,
        {
          ...(maxInputTokens != null ? { inputTokenLimit: maxInputTokens } : {}),
          ...(maxOutputTokens != null ? { outputTokenLimit: maxOutputTokens } : {}),
        },
        typeof supportsVision === "boolean" ? supportsVision : undefined,
        generationConfig,
        typeof isFree === "boolean" ? isFree : undefined
      );
      return Response.json(
        withAddTimeContextOverride(provider, modelId, model, contextWindowOverride)
      );
    }

    const settings = (await getSettings()) as Record<string, unknown>;
    const shouldDefaultHide = isProviderDefaultHiddenModelsEnabled(settings, provider);
    const builtInIds = shouldDefaultHide ? builtInCatalogModelIds(provider) : undefined;
    const newModel = {
      id: modelId,
      name: modelName || modelId,
      source: "imported",
      apiFormat: apiFormat || "chat-completions",
      supportedEndpoints: supportedEndpoints || ["chat"],
      ...(targetFormat ? { targetFormat } : {}),
      ...(maxInputTokens != null ? { inputTokenLimit: maxInputTokens } : {}),
      ...(maxOutputTokens != null ? { outputTokenLimit: maxOutputTokens } : {}),
      ...(typeof supportsVision === "boolean" ? { supportsVision } : {}),
      ...(typeof isFree === "boolean" ? { isFree } : {}),
      ...(generationConfig && generationConfig.preset ? { generationConfig } : {}),
    };
    const model = addCustomModelWithDefaultHiddenSync({
      providerId: provider,
      canonicalId: resolveProviderId(provider),
      newModel,
      shouldDefaultHide,
      builtInIds,
    });
    return Response.json(
      withAddTimeContextOverride(provider, modelId, model, contextWindowOverride)
    );
  } catch (error) {
    console.error("Error adding provider model:", error);
    return Response.json(
      { error: { message: "Failed to add provider model", type: "server_error" } },
      { status: 500 }
    );
  }
}

function buildCompatPatchFromBody(
  raw: Record<string, unknown>,
  parsed: {
    normalizeToolCallId?: boolean;
    preserveOpenAIDeveloperRole?: boolean | null;
    compatByProtocol?: ModelCompatPatch["compatByProtocol"];
    upstreamHeaders?: Record<string, string> | null;
    apiFormat?: string;
    targetFormat?: string;
    supportsVision?: boolean | null;
  }
): ModelCompatPatch {
  const patch: ModelCompatPatch = {};
  if ("normalizeToolCallId" in raw && typeof parsed.normalizeToolCallId === "boolean") {
    patch.normalizeToolCallId = parsed.normalizeToolCallId;
  }
  if ("preserveOpenAIDeveloperRole" in raw) {
    patch.preserveOpenAIDeveloperRole =
      parsed.preserveOpenAIDeveloperRole === null ||
      typeof parsed.preserveOpenAIDeveloperRole === "boolean"
        ? parsed.preserveOpenAIDeveloperRole
        : undefined;
  }
  if ("compatByProtocol" in raw) {
    if (parsed.compatByProtocol === null) {
      patch.compatByProtocol = null;
    } else if (parsed.compatByProtocol && typeof parsed.compatByProtocol === "object") {
      patch.compatByProtocol = parsed.compatByProtocol;
    }
  }
  if ("upstreamHeaders" in raw) {
    patch.upstreamHeaders =
      parsed.upstreamHeaders === null || typeof parsed.upstreamHeaders === "object"
        ? parsed.upstreamHeaders
        : undefined;
  }
  if ("apiFormat" in raw) {
    patch.apiFormat = typeof parsed.apiFormat === "string" ? parsed.apiFormat : null;
  }
  if ("targetFormat" in raw) {
    patch.targetFormat = typeof parsed.targetFormat === "string" ? parsed.targetFormat : null;
  }
  if ("supportsVision" in raw) {
    patch.supportsVision =
      parsed.supportsVision === null || typeof parsed.supportsVision === "boolean"
        ? parsed.supportsVision
        : undefined;
  }
  return patch;
}

/**
 * PUT /api/provider-models
 * Body: { provider, modelId, modelName?, apiFormat?, supportedEndpoints? }
 * A body with only `contextWindowOverride` next to provider/modelId never creates a custom-model row.
 */
export async function PUT(request) {
  let rawBody;
  try {
    rawBody = await request.json();
  } catch {
    return Response.json(
      { error: { message: "Invalid JSON body", type: "validation_error" } },
      { status: 400 }
    );
  }

  try {
    if (!(await isAuthenticated(request))) {
      return Response.json(
        { error: { message: "Authentication required", type: "invalid_api_key" } },
        { status: 401 }
      );
    }

    const validation = validateBody(providerModelMutationSchema, rawBody);
    if (isValidationFailure(validation)) {
      return Response.json({ error: validation.error }, { status: 400 });
    }

    const {
      provider,
      modelId,
      modelName,
      apiFormat,
      supportedEndpoints,
      targetFormat,
      normalizeToolCallId,
      preserveOpenAIDeveloperRole,
      upstreamHeaders,
      compatByProtocol,
      contextWindowOverride,
      supportsVision,
      generationConfig,
      isFree,
    } = validation.data;

    const raw = rawBody as Record<string, unknown>;
    const updates: Record<string, unknown> = {};
    if ("modelName" in raw) updates.modelName = modelName;
    if ("apiFormat" in raw) updates.apiFormat = apiFormat;
    if ("supportedEndpoints" in raw) updates.supportedEndpoints = supportedEndpoints;
    if ("targetFormat" in raw) updates.targetFormat = targetFormat;
    if ("normalizeToolCallId" in raw) updates.normalizeToolCallId = normalizeToolCallId;
    if ("preserveOpenAIDeveloperRole" in raw)
      updates.preserveOpenAIDeveloperRole = preserveOpenAIDeveloperRole;
    if ("upstreamHeaders" in raw) updates.upstreamHeaders = upstreamHeaders;
    if ("supportsVision" in raw) updates.supportsVision = supportsVision;
    if ("isFree" in raw) updates.isFree = isFree;
    // #9820: video-generation job preset — schema is non-nullable optional, so
    // presence implies a well-formed { preset } object; null is rejected by Zod.
    if ("generationConfig" in raw && generationConfig !== undefined) {
      updates.generationConfig = generationConfig;
    }
    if ("compatByProtocol" in raw && compatByProtocol !== undefined) {
      updates.compatByProtocol = compatByProtocol;
    }

    const keys = getProviderStorageKeysRequestedFirst(provider);
    const canonicalId = resolveProviderId(provider);

    // #4125: manual context-window override — persisted in the Feature-5004
    // `model_context_overrides` table (source="manual"), independent of the
    // customModels JSON row, so it applies whether or not other fields changed.
    let contextWindowOverrideResult: number | null | undefined;
    if ("contextWindowOverride" in raw) {
      if (contextWindowOverride == null) {
        for (const key of keys) removeModelContextOverride(key, modelId);
        contextWindowOverrideResult = null;
      } else {
        for (const key of keys) {
          if (key !== canonicalId) removeModelContextOverride(key, modelId);
        }
        setModelContextOverride(canonicalId, modelId, contextWindowOverride, "manual");
        contextWindowOverrideResult = contextWindowOverride;
      }
    }

    const model = await updateCustomModelAcrossKeys(keys, modelId, updates);
    const compatPatch = buildCompatPatchFromBody(raw, {
      normalizeToolCallId,
      preserveOpenAIDeveloperRole,
      compatByProtocol,
      upstreamHeaders,
      apiFormat,
      targetFormat,
      supportsVision,
    });

    if (!model) {
      const rawKeys = Object.keys(raw);
      // isFree is intentionally excluded: it has no compat-override home (customModels row only),
      // so a PUT with isFree against a missing row must 404 rather than enter the compat branch.
      const compatOnly =
        rawKeys.length > 0 &&
        rawKeys.every((k) =>
          [
            "provider",
            "modelId",
            "modelName",
            "source",
            "normalizeToolCallId",
            "preserveOpenAIDeveloperRole",
            "upstreamHeaders",
            "compatByProtocol",
            "contextWindowOverride",
            "apiFormat",
            "targetFormat",
            "supportsVision",
          ].includes(k)
        ) &&
        ("normalizeToolCallId" in raw ||
          "preserveOpenAIDeveloperRole" in raw ||
          "upstreamHeaders" in raw ||
          "compatByProtocol" in raw ||
          "contextWindowOverride" in raw ||
          "apiFormat" in raw ||
          "targetFormat" in raw ||
          "supportsVision" in raw);
      if (compatOnly) {
        const knownProvider =
          !!provider &&
          (Object.prototype.hasOwnProperty.call(
            AI_PROVIDERS as Record<string, unknown>,
            canonicalId
          ) ||
            isOpenAICompatibleProvider(provider) ||
            isAnthropicCompatibleProvider(provider));
        if (!knownProvider) {
          return Response.json(
            { error: { message: "Unknown provider", type: "validation_error" } },
            { status: 400 }
          );
        }
        if (Object.keys(compatPatch).length > 0) {
          let updatedCanonical = false;
          for (const key of keys) {
            if (getModelCompatOverrides(key).some((entry) => entry.id === modelId)) {
              mergeModelCompatOverride(key, modelId, compatPatch);
              if (key === canonicalId) updatedCanonical = true;
            }
          }
          if (!updatedCanonical) {
            mergeModelCompatOverride(canonicalId, modelId, compatPatch);
          }
        }
        return Response.json({
          ok: true,
          modelCompatOverrides: collectCompatOverridesAcrossKeys(provider),
          ...(contextWindowOverrideResult !== undefined
            ? { contextWindowOverride: contextWindowOverrideResult }
            : {}),
        });
      }
      return Response.json(
        { error: { message: "Model not found", type: "not_found" } },
        { status: 404 }
      );
    }

    // Keep any pre-existing modelCompatOverrides entries aligned across storage keys
    // so clearing fields on a custom row never falls through to stale compat overrides.
    if (Object.keys(compatPatch).length > 0) {
      for (const key of keys) {
        if (getModelCompatOverrides(key).some((entry) => entry.id === modelId)) {
          mergeModelCompatOverride(key, modelId, compatPatch);
        }
      }
    }

    return Response.json({
      model,
      ...(contextWindowOverrideResult !== undefined
        ? { contextWindowOverride: contextWindowOverrideResult }
        : {}),
    });
  } catch (error) {
    console.error("Error updating provider model:", error);
    return Response.json(
      { error: { message: "Failed to update provider model", type: "server_error" } },
      { status: 500 }
    );
  }
}

/**
 * PATCH /api/provider-models?provider=<id>&modelId=<modelId>
 * Body: { isHidden: boolean, modelIds?: string[] }
 */
export async function PATCH(request) {
  let rawBody;
  try {
    rawBody = await request.json();
  } catch {
    return Response.json(
      { error: { message: "Invalid JSON body", type: "validation_error" } },
      { status: 400 }
    );
  }

  try {
    if (!(await isAuthenticated(request))) {
      return Response.json(
        { error: { message: "Authentication required", type: "invalid_api_key" } },
        { status: 401 }
      );
    }

    const { searchParams } = new URL(request.url);
    const provider = searchParams.get("provider");
    const body =
      rawBody && typeof rawBody === "object" && !Array.isArray(rawBody)
        ? (rawBody as Record<string, unknown>)
        : {};

    if (!provider) {
      return Response.json(
        { error: { message: "provider query param is required", type: "validation_error" } },
        { status: 400 }
      );
    }

    if (typeof body.isHidden !== "boolean") {
      return Response.json(
        { error: { message: "isHidden boolean is required", type: "validation_error" } },
        { status: 400 }
      );
    }

    const modelIds = normalizeRequestedModelIds(searchParams, body);
    if (modelIds.length === 0) {
      return Response.json(
        {
          error: {
            message: "modelId query param or body.modelIds is required",
            type: "validation_error",
          },
        },
        { status: 400 }
      );
    }

    for (const modelId of modelIds) setVisibilityAcrossKeys(provider, modelId, body.isHidden);

    const aliasChanges =
      body.isHidden === true
        ? { removed: await deleteManagedAvailableModelAliases(provider, modelIds), assigned: [] }
        : {
            removed: [],
            assigned: (
              await syncManagedAvailableModelAliases(provider, modelIds, {
                pruneMissing: false,
                requireLiveInventory: true,
              })
            ).assignedAliases,
          };

    return Response.json({
      ok: true,
      updated: modelIds.length,
      aliasChanges,
      models: await collectProviderModelsAcrossKeys(provider),
      modelCompatOverrides: collectCompatOverridesAcrossKeys(provider),
    });
  } catch (error) {
    console.error("Error patching provider models:", error);
    return Response.json(
      { error: { message: "Failed to update provider models", type: "server_error" } },
      { status: 500 }
    );
  }
}

function clearAllProviderModelsAcrossKeys(keys: readonly string[]) {
  return clearAllProviderModelsAcrossKeysSync(keys, getManagedAvailableModelStoragePrefixes(keys));
}

async function deleteSingleProviderModelAcrossKeys(
  keys: readonly string[],
  canonicalId: string,
  modelId: string,
  resetOverride: boolean
) {
  // Resetting a user-owned overlay must never delete the same-id synced base.
  // The normal delete action retains its existing behavior for a standalone
  // synced row, while the detail-page reset control uses resetOverride=true.
  // When a plain DELETE removes only a custom overlay and leaves a synced copy
  // behind, preserve provider-level visibility so discovery hides are not dropped.
  const preserveForRemainingSynced =
    !resetOverride && hasSyncedAvailableModelAcrossKeysSync(keys, modelId);
  let removedCustom = false;
  for (const key of keys) {
    if (
      await removeCustomModel(key, modelId, {
        preserveCompatVisibility: resetOverride || preserveForRemainingSynced,
        preserveRemovedRowVisibility: preserveForRemainingSynced,
      })
    ) {
      removedCustom = true;
    }
  }
  let removedSynced = false;
  if (!removedCustom && !resetOverride) {
    for (const key of keys) {
      if (await removeSyncedAvailableModel(key, modelId)) removedSynced = true;
    }
  }
  const removed = removedCustom || removedSynced;
  if (resetOverride && removedCustom) {
    for (const key of keys) removeModelContextOverride(key, modelId);
    const aliasChanges = await syncManagedAvailableModelAliases(canonicalId, [modelId], {
      pruneMissing: false,
      requireLiveInventory: true,
    });
    return { removed, resetOverride: true, aliasChanges };
  }

  const removedAliasSet = new Set<string>();
  for (const key of keys) {
    for (const alias of await deleteManagedAvailableModelAliases(key, [modelId])) {
      removedAliasSet.add(alias);
    }
  }
  return { removed, aliasChanges: { removed: [...removedAliasSet], assigned: [] } };
}

/**
 * DELETE /api/provider-models?provider=<id>&model=<modelId>
 */
export async function DELETE(request) {
  try {
    // Require authentication for security
    if (!(await isAuthenticated(request))) {
      return Response.json(
        { error: { message: "Authentication required", type: "invalid_api_key" } },
        { status: 401 }
      );
    }

    const { searchParams } = new URL(request.url);
    const provider = searchParams.get("provider");
    const modelId = searchParams.get("model");
    const resetOverride = searchParams.get("resetOverride") === "true";

    if (!provider) {
      return Response.json(
        {
          error: {
            message: "provider query param is required",
            type: "validation_error",
          },
        },
        { status: 400 }
      );
    }

    const keys = getProviderStorageKeysRequestedFirst(provider);
    if (searchParams.get("all") === "true") {
      return Response.json(clearAllProviderModelsAcrossKeys(keys));
    }

    if (!modelId) {
      return Response.json(
        {
          error: {
            message: "model query param is required (or use all=true)",
            type: "validation_error",
          },
        },
        { status: 400 }
      );
    }

    return Response.json(
      await deleteSingleProviderModelAcrossKeys(
        keys,
        resolveProviderId(provider),
        modelId,
        resetOverride
      )
    );
  } catch (error) {
    console.error("Error removing provider model:", error);
    return Response.json(
      { error: { message: "Failed to remove provider model", type: "server_error" } },
      { status: 500 }
    );
  }
}
