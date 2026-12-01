import { PROVIDER_MODELS, PROVIDER_ID_TO_ALIAS } from "@/shared/constants/models";
import { sanitizeErrorMessage } from "@omniroute/open-sse/utils/error";
import { isChatSelectableModel } from "@omniroute/open-sse/services/modelEndpointPolicy";
import { getAllCustomModels, type SyncedAvailableModel } from "@/lib/db/models";
import {
  getActiveSyncedCatalog,
  getAllActiveSyncedModels,
} from "@/lib/db/models/activeSyncedCatalog";
import { getProviderConnections } from "@/lib/db/providers";
import { getResolvedModelCapabilities } from "@/lib/modelCapabilities";
import { getSyncedCapabilities } from "@/lib/modelsDevSync";
import { mergeCustomModelMetadata } from "@/lib/providers/modelMetadataPrecedence";

/**
 * Build the set of provider keys (raw id + alias) that have at least one active/validated
 * connection. Mirrors the active-provider filter used by the OpenAI-format /v1/models
 * catalog so /v1beta/models only lists models the user can actually call (#2483).
 */
async function getActiveProviderKeys(): Promise<Set<string>> {
  const keys = new Set<string>();
  try {
    const connections = await getProviderConnections();
    for (const conn of connections) {
      if (conn.isActive === false) continue;
      const provider = conn.provider;
      if (!provider) continue;
      keys.add(provider);
      const alias = (PROVIDER_ID_TO_ALIAS as Record<string, string>)[provider];
      if (alias) keys.add(alias);
    }
  } catch (e) {
    // DB unavailable — return empty set (safe default: list nothing provider-gated)
    console.error("[v1beta/models] Could not fetch provider connections:", e);
  }
  return keys;
}

type GeminiModelEntry = Record<string, unknown> & { name: string };
type SyncedGeminiModel = SyncedAvailableModel;

function toSyncedGeminiEntry(m: SyncedGeminiModel, name: string): GeminiModelEntry {
  return {
    name,
    displayName: m.name || m.id,
    ...(typeof m.description === "string" ? { description: m.description } : {}),
    supportedGenerationMethods: ["generateContent"],
    inputTokenLimit: typeof m.inputTokenLimit === "number" ? m.inputTokenLimit : 128000,
    outputTokenLimit: typeof m.outputTokenLimit === "number" ? m.outputTokenLimit : 8192,
    ...(m.supportsThinking === true ? { thinking: true } : {}),
  };
}

/** Gemini: synced models only; embeddings/images entries are not generateContent models. */
async function appendSyncedGeminiModels(
  models: GeminiModelEntry[],
  activeKeys: ReadonlySet<string>,
  nonChatSyncedNames: Set<string>
): Promise<void> {
  try {
    const syncedGeminiModels = activeKeys.has("gemini")
      ? (await getActiveSyncedCatalog("gemini")).models
      : [];
    for (const m of syncedGeminiModels) {
      if (!m || typeof m.id !== "string") continue;
      const name = `models/gemini/${m.id}`;
      if (!isChatSelectableModel("gemini", m)) {
        nonChatSyncedNames.add(name);
        continue;
      }
      models.push(toSyncedGeminiEntry(m, name));
    }
  } catch (err) {
    console.error("[v1beta/models] Error fetching synced Gemini models:", err);
  }
}

function parseSupportedEndpoints(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const endpoints = value.filter(
    (entry): entry is string => typeof entry === "string" && entry.trim().length > 0
  );
  return endpoints.length > 0 ? endpoints : undefined;
}

/**
 * Custom rows (manual or /models-imported) keep their endpoints; non-chat ones
 * are skipped. An untagged legacy row cannot resurrect a synced non-chat model.
 */
function isCustomModelChatSelectable(
  providerId: string,
  model: Record<string, unknown>,
  name: string,
  nonChatSyncedNames: ReadonlySet<string>
): boolean {
  const supportedEndpoints = parseSupportedEndpoints(model.supportedEndpoints);
  if (!isChatSelectableModel(providerId, { id: String(model.id), supportedEndpoints })) {
    return false;
  }
  if (!supportedEndpoints?.length && nonChatSyncedNames.has(name)) {
    return false;
  }
  return true;
}

function toCustomModelEntry(
  providerId: string,
  m: Record<string, unknown>,
  name: string
): GeminiModelEntry {
  const resolved = getResolvedModelCapabilities({
    provider: providerId,
    model: String(m.id),
  });
  return {
    name,
    displayName: m.name || m.id,
    ...(typeof m.description === "string" ? { description: m.description } : {}),
    supportedGenerationMethods: ["generateContent"],
    inputTokenLimit:
      typeof m.inputTokenLimit === "number"
        ? m.inputTokenLimit
        : resolved.maxInputTokens || resolved.contextWindow || 128000,
    outputTokenLimit:
      typeof m.outputTokenLimit === "number"
        ? m.outputTokenLimit
        : resolved.maxOutputTokens || 8192,
    ...(typeof m.supportsThinking === "boolean"
      ? { thinking: m.supportsThinking }
      : resolved.supportsThinking === true
        ? { thinking: true }
        : {}),
  };
}

function appendProviderCustomModels(
  models: GeminiModelEntry[],
  existingNames: Set<string>,
  providerId: string,
  rawModels: unknown[],
  nonChatSyncedNames: ReadonlySet<string>
): void {
  for (const model of rawModels) {
    if (!model || typeof model !== "object" || typeof (model as { id?: unknown }).id !== "string")
      continue;
    const m = model as Record<string, unknown>;
    if (m.isHidden === true) continue;
    const name = `models/${providerId}/${m.id}`;
    if (!isCustomModelChatSelectable(providerId, m, name, nonChatSyncedNames)) continue;
    const customEntry = toCustomModelEntry(providerId, m, name);
    const existingIndex = models.findIndex((entry) => entry.name === name);
    if (existingIndex !== -1) {
      models[existingIndex] = mergeCustomModelMetadata(models[existingIndex], customEntry);
      continue;
    }
    models.push(customEntry);
    existingNames.add(name);
  }
}

/** Custom models (use stored metadata from provider APIs). */
async function appendCustomModels(
  models: GeminiModelEntry[],
  existingNames: Set<string>,
  activeKeys: ReadonlySet<string>,
  nonChatSyncedNames: ReadonlySet<string>
): Promise<void> {
  try {
    const customModelsMap = (await getAllCustomModels()) as Record<string, unknown>;
    for (const [providerId, rawModels] of Object.entries(customModelsMap)) {
      // Skip Gemini — handled by syncedAvailableModels above
      if (!Array.isArray(rawModels) || providerId === "gemini" || !activeKeys.has(providerId)) {
        continue;
      }
      appendProviderCustomModels(models, existingNames, providerId, rawModels, nonChatSyncedNames);
    }
  } catch {
    // Custom models are optional — skip on error
  }
}

/**
 * Handle CORS preflight
 */
export async function OPTIONS() {
  return new Response(null, {
    headers: {
      "Access-Control-Allow-Methods": "GET, OPTIONS",
      "Access-Control-Allow-Headers": "*",
    },
  });
}

/**
 * GET /v1beta/models - Gemini compatible models list
 * Returns models in Gemini API format with real token limits when available.
 */
export async function GET() {
  try {
    getSyncedCapabilities();
    const models: GeminiModelEntry[] = [];
    const existingNames = new Set<string>();
    // Synced non-chat names: an untagged custom row must not resurrect them as chat.
    const nonChatSyncedNames = new Set<string>();

    // Only list models whose provider has an active/validated connection (#2483).
    const activeKeys = await getActiveProviderKeys();

    // Built-in models (hardcoded defaults)
    for (const [provider, providerModels] of Object.entries(PROVIDER_MODELS)) {
      if (!activeKeys.has(provider)) continue;
      for (const model of providerModels) {
        const name = `models/${provider}/${model.id}`;
        if (existingNames.has(name)) continue;
        const resolved = getResolvedModelCapabilities({ provider, model: model.id });
        models.push({
          name,
          displayName: model.name || model.id,
          description: `${provider} model: ${model.name || model.id}`,
          supportedGenerationMethods: ["generateContent"],
          inputTokenLimit: resolved.maxInputTokens || resolved.contextWindow || 128000,
          outputTokenLimit: resolved.maxOutputTokens || 8192,
          ...(resolved.supportsThinking === true ? { thinking: true } : {}),
        });
        existingNames.add(name);
      }
    }

    // Gemini: always replace hardcoded entries with synced models (no fallback)
    // Always remove hardcoded gemini entries — even if sync returns empty
    for (let i = models.length - 1; i >= 0; i--) {
      if (models[i].name.startsWith("models/gemini/")) models.splice(i, 1);
    }
    await appendSyncedGeminiModels(models, activeKeys, nonChatSyncedNames);

    // Synced/imported models for non-Gemini providers
    try {
      const syncedModelsMap = await getAllActiveSyncedModels();
      for (const [providerId, syncedModels] of Object.entries(syncedModelsMap)) {
        if (providerId === "gemini") continue;
        if (!activeKeys.has(providerId)) continue;
        if (!Array.isArray(syncedModels)) continue;
        for (const m of syncedModels) {
          if (!m || typeof m.id !== "string") continue;
          const name = `models/${providerId}/${m.id}`;
          // Embeddings/images models (kept for self-hosted hosts, #11088) are not
          // Gemini generateContent chat models.
          if (!isChatSelectableModel(providerId, m)) {
            nonChatSyncedNames.add(name);
            continue;
          }
          if (existingNames.has(name)) continue;
          const resolved = getResolvedModelCapabilities({
            provider: providerId,
            model: m.id,
          });
          models.push({
            name,
            displayName: m.name || m.id,
            ...(typeof m.description === "string" ? { description: m.description } : {}),
            supportedGenerationMethods: ["generateContent"],
            inputTokenLimit:
              typeof m.inputTokenLimit === "number"
                ? m.inputTokenLimit
                : resolved.maxInputTokens || resolved.contextWindow || 128000,
            outputTokenLimit:
              typeof m.outputTokenLimit === "number"
                ? m.outputTokenLimit
                : resolved.maxOutputTokens || 8192,
            ...(m.supportsThinking === true || resolved.supportsThinking === true
              ? { thinking: true }
              : {}),
          });
          existingNames.add(name);
        }
      }
    } catch {
      // Synced models are optional — skip on error
    }

    await appendCustomModels(models, existingNames, activeKeys, nonChatSyncedNames);

    return Response.json({ models });
  } catch (error: any) {
    console.log("Error fetching models:", error);
    return Response.json({ error: { message: sanitizeErrorMessage(error) } }, { status: 500 });
  }
}
