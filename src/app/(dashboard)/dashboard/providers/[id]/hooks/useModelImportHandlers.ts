"use client";

/**
 * useModelImportHandlers — Issue #3501 Phase 1k
 *
 * Owns import-progress state and handlers that were previously inline in
 * ProviderDetailPageClient:
 *  - importingModels, showImportModal, importProgress, togglingAutoSync
 *  - handleImportModels, handleCompatibleImportWithProgress, handleToggleAutoSync
 *  - canImportModels (derived), isAutoSyncEnabled (derived)
 *
 * Cycle-safe: imports only from leaf modules and React.
 * No import from ProviderDetailPageClient.
 */

import React, { useState } from "react";
import { isSelfHostedChatProvider } from "@/shared/constants/providers";
import {
  hasExplicitEndpointList,
  toCanonicalProviderModelEndpoints,
} from "@/shared/constants/modelSupportedEndpoints";
import { providerText, type ProviderMessageTranslator } from "../providerPageHelpers";
import { extractImportWarning } from "./modelImportWarning";

/**
 * `/models` import URL. Self-hosted passthrough providers (ollama-local,
 * lm-studio, ...) keep their embedding/image models (#11088), so they skip the
 * chat-only projection every other provider still applies (#11271).
 */
export function buildImportModelsUrl(importTargetId: string, providerId: string): string {
  const chatOnly = isSelfHostedChatProvider(providerId) ? "" : "&chatOnly=true";
  return `/api/providers/${encodeURIComponent(importTargetId)}/models?refresh=true${chatOnly}`;
}

/** `providerModelMutationSchema` apiFormat values, plus the discovery aliases that map onto them. */
const PROVIDER_MODEL_API_FORMATS = new Set([
  "chat-completions",
  "responses",
  "embeddings",
  "rerank",
  "audio-transcriptions",
  "audio-speech",
  "images-generations",
  "video",
]);
const API_FORMAT_ALIASES: Record<string, string> = {
  images: "images-generations",
  videos: "video",
  embedding: "embeddings",
  chat: "chat-completions",
};

export interface ImportableModelLike {
  id?: string;
  name?: string;
  model?: string;
  apiFormat?: unknown;
  supportedEndpoints?: unknown;
}

function toProviderModelApiFormat(apiFormat: unknown): string | undefined {
  if (typeof apiFormat !== "string") return undefined;
  const key = apiFormat.trim().toLowerCase();
  const normalized = Object.hasOwn(API_FORMAT_ALIASES, key) ? API_FORMAT_ALIASES[key] : key;
  return PROVIDER_MODEL_API_FORMATS.has(normalized) ? normalized : undefined;
}

/**
 * `POST /api/provider-models` body with schema-valid apiFormat / endpoint tags only.
 * Null when discovery sent explicit tags none of which is canonical (e.g. only
 * `/v1/moderations`): omitting them would let the schema default the model to chat.
 */
export function buildProviderModelImportPayload(providerId: string, model: ImportableModelLike) {
  const modelId = model.id || model.name || model.model || "";
  const apiFormat = toProviderModelApiFormat(model.apiFormat);
  const supportedEndpoints = toCanonicalProviderModelEndpoints(model.supportedEndpoints);
  if (hasExplicitEndpointList(model.supportedEndpoints) && !supportedEndpoints) return null;
  return {
    provider: providerId,
    modelId,
    modelName: model.name || modelId,
    source: "imported" as const,
    ...(apiFormat ? { apiFormat } : {}),
    ...(supportedEndpoints ? { supportedEndpoints } : {}),
  };
}

export type PersistImportedModelResult =
  { ok: true } | { ok: false; skipped: true } | { ok: false; status: number; error: string };

export interface PersistImportedModelParams {
  providerId: string;
  providerStorageAlias: string;
  model: ImportableModelLike;
  modelAliases: Record<string, string>;
  handleSetAlias: (modelId: string, alias: string, providerAlias: string) => Promise<void>;
  fetchImpl?: (url: string, init: RequestInit) => Promise<Response>;
}

async function readSaveError(res: Response): Promise<string> {
  const text = await res.text().catch(() => "");
  try {
    const { error } = JSON.parse(text) as { error?: string | { message?: string } };
    const message = typeof error === "string" ? error : error?.message;
    if (message) return message;
  } catch {
    // Non-JSON error body: report the raw text.
  }
  return text.trim() || `HTTP ${res.status}`;
}

/** Saved-model body, or null when it is empty / not JSON. */
async function readJsonOrNull(res: Response): Promise<{ model?: { isHidden?: unknown } } | null> {
  try {
    return await res.json();
  } catch {
    return null;
  }
}

/** Save one imported model; its alias is set only once the save actually persisted. */
export async function persistImportedModel({
  providerId,
  providerStorageAlias,
  model,
  modelAliases,
  handleSetAlias,
  fetchImpl = fetch,
}: PersistImportedModelParams): Promise<PersistImportedModelResult> {
  const payload = buildProviderModelImportPayload(providerId, model);
  if (!payload || !payload.modelId) return { ok: false, skipped: true };
  const { modelId } = payload;
  const saveRes = await fetchImpl("/api/provider-models", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!saveRes.ok) {
    return { ok: false, status: saveRes.status, error: await readSaveError(saveRes) };
  }
  // Provider default-hidden: a hidden import must not get a routable alias.
  const added = await readJsonOrNull(saveRes);
  const baseAlias = modelId.split("/").pop() || modelId;
  if (!modelAliases[baseAlias] && added?.model?.isHidden !== true) {
    await handleSetAlias(modelId, baseAlias, providerStorageAlias);
  }
  return { ok: true };
}

export interface ImportCompletionCounts {
  importedCount: number;
  failedCount: number;
  skippedCount: number;
}

export interface ImportCompletionUpdate {
  phase: "done" | "error";
  status: string;
  log: string;
  error: string;
}

/**
 * Final import status. Failed saves and models skipped for unsupported endpoint
 * tags are reported as such, never as "already exists" (that only fits 0/0/0).
 */
export function buildImportCompletionUpdate(
  counts: ImportCompletionCounts,
  t: ProviderMessageTranslator
): ImportCompletionUpdate {
  const { importedCount, failedCount, skippedCount } = counts;
  if (importedCount > 0) {
    return {
      phase: "done",
      status: t("importSuccessCount", { count: importedCount }),
      log: t("importDoneCount", { count: importedCount }),
      error: "",
    };
  }
  if (failedCount > 0) {
    const summary =
      skippedCount > 0
        ? providerText(
            t,
            "importFailedSkippedSummary",
            "Failed to import {failedCount} model(s) ({skippedCount} skipped)",
            { failedCount, skippedCount }
          )
        : providerText(t, "importFailedSummary", "Failed to import {failedCount} model(s)", {
            failedCount,
          });
    return {
      phase: "error",
      status: providerText(t, "failedImportModels", "Failed to import models"),
      log: summary,
      error: summary,
    };
  }
  if (skippedCount > 0) {
    const summary = providerText(
      t,
      "importSkippedSummary",
      "No models imported ({count} skipped due to unsupported endpoints)",
      { count: skippedCount }
    );
    return { phase: "done", status: summary, log: summary, error: "" };
  }
  return {
    phase: "done",
    status: t("noNewModelsAddedExisting"),
    log: t("noNewModelsAdded"),
    error: "",
  };
}

interface NotifyStore {
  success: (message: string, title?: string) => number;
  error: (message: string, title?: string) => number;
  warning: (message: string, title?: string) => number;
  info: (message: string, title?: string) => number;
}

// ──── types ──────────────────────────────────────────────────────────────────

export interface ImportProgress {
  current: number;
  total: number;
  phase: "idle" | "fetching" | "importing" | "done" | "error";
  status: string;
  logs: string[];
  error: string;
  importedCount: number;
}

export interface UseModelImportHandlersParams {
  providerId: string;
  models: Array<{ id: string; name?: string }>;
  modelMeta: { customModels: Array<{ id: string }>; modelCompatOverrides?: unknown[] };
  modelAliases: Record<string, string>;
  connections: Array<{
    id?: string;
    isActive?: boolean;
    providerSpecificData?: Record<string, unknown>;
  }>;
  isFreeNoAuth: boolean;
  handleSetAlias: (modelId: string, alias: string, providerAlias: string) => Promise<void>;
  fetchAliases: () => Promise<void>;
  fetchProviderModelMeta: () => Promise<void>;
  fetchConnections: () => Promise<void>;
  notify: NotifyStore;
  t: ProviderMessageTranslator;
  providerStorageAlias: string;
}

export interface UseModelImportHandlersReturn {
  importingModels: boolean;
  showImportModal: boolean;
  importProgress: ImportProgress;
  togglingAutoSync: boolean;
  togglingAutoFetchModels: boolean;
  canImportModels: boolean;
  isAutoSyncEnabled: boolean;
  isAutoFetchModelsEnabled: boolean;
  setShowImportModal: (v: boolean) => void;
  setImportProgress: React.Dispatch<React.SetStateAction<ImportProgress>>;
  handleImportModels: () => Promise<void>;
  handleCompatibleImportWithProgress: (connectionId: string) => Promise<void>;
  handleToggleAutoSync: () => Promise<void>;
  handleToggleAutoFetchModels: () => Promise<void>;
}

// ──── hook ───────────────────────────────────────────────────────────────────

export function useModelImportHandlers({
  providerId,
  models,
  modelMeta,
  modelAliases,
  connections,
  isFreeNoAuth,
  handleSetAlias,
  fetchAliases,
  fetchProviderModelMeta,
  fetchConnections,
  notify,
  t,
  providerStorageAlias,
}: UseModelImportHandlersParams): UseModelImportHandlersReturn {
  const [importingModels, setImportingModels] = useState(false);
  const [showImportModal, setShowImportModal] = useState(false);
  const [importProgress, setImportProgress] = useState<ImportProgress>({
    current: 0,
    total: 0,
    phase: "idle",
    status: "",
    logs: [],
    error: "",
    importedCount: 0,
  });
  const [togglingAutoSync, setTogglingAutoSync] = useState(false);
  const [togglingAutoFetchModels, setTogglingAutoFetchModels] = useState(false);

  // Derived
  const canImportModels = isFreeNoAuth || connections.some((conn) => conn.isActive !== false);
  const activeConnections = connections.filter((conn) => conn.isActive !== false);
  // Mixed-state semantics (design §6): the master toggle reads OFF if any active
  // connection has autoSync off; toggling from a mixed state turns all active ON.
  // No tri-state UI — the master toggle is a pure binary all-on switch.
  const isAutoSyncEnabled =
    activeConnections.length > 0 &&
    activeConnections.every((conn) => !!conn.providerSpecificData?.autoSync);
  // Discovery persists its response in the synced-model cache, so opt in on every
  // active connection before treating the provider-level control as enabled.
  const isAutoFetchModelsEnabled =
    activeConnections.length > 0 &&
    activeConnections.every((conn) => conn.providerSpecificData?.autoFetchModels === true);

  const handleImportModels = async () => {
    if (importingModels) return;
    const activeConnection = connections.find((conn) => conn.isActive !== false);
    if (!activeConnection && !isFreeNoAuth) return;
    const importTargetId = activeConnection?.id ?? providerId;

    setImportingModels(true);
    setShowImportModal(true);
    setImportProgress({
      current: 0,
      total: 0,
      phase: "fetching",
      status: t("fetchingModels"),
      logs: [],
      error: "",
      importedCount: 0,
    });

    try {
      const res = await fetch(buildImportModelsUrl(importTargetId, providerId));
      const data = await res.json();
      if (!res.ok) {
        setImportProgress((prev) => ({
          ...prev,
          phase: "error",
          status: t("failedFetchModels"),
          error: data.error || t("failedImportModels"),
        }));
        return;
      }
      const fetchedModels = data.models || [];
      const importWarning = extractImportWarning(data);
      if (fetchedModels.length === 0) {
        setImportProgress((prev) => ({
          ...prev,
          phase: "done",
          status: t("noModelsFound"),
          logs: [t("noModelsReturnedFromEndpoint")],
        }));
        return;
      }

      const existingIds = new Set([
        ...(modelMeta.customModels || []).map((m: any) => m.id),
        ...models.map((m: any) => m.id),
      ]);
      const newModels = fetchedModels.filter(
        (model: any) => !existingIds.has(model.id || model.name || model.model)
      );

      if (newModels.length === 0) {
        setImportProgress((prev) => ({
          ...prev,
          phase: "done",
          status: t("allModelsAlreadyImported") || "All models already imported",
          logs: [
            ...(importWarning ? [importWarning] : []),
            t("noNewModelsToImport") || "No new models to import",
          ],
          importedCount: 0,
          total: 0,
          current: 0,
        }));
        return;
      }

      setImportProgress((prev) => ({
        ...prev,
        phase: "importing",
        total: newModels.length,
        current: 0,
        status: t("importingModelsProgress", { current: 0, total: newModels.length }),
        logs: [
          ...(importWarning ? [importWarning] : []),
          t("foundModelsStartingImport", { count: newModels.length }),
          ...(newModels.length < fetchedModels.length
            ? [
                t("skippingExistingModels", { count: fetchedModels.length - newModels.length }) ||
                  `Skipping ${fetchedModels.length - newModels.length} existing models`,
              ]
            : []),
        ],
      }));

      let importedCount = 0;
      let failedCount = 0;
      let skippedCount = 0;
      for (let i = 0; i < newModels.length; i++) {
        const model = newModels[i];
        const modelId = model.id || model.name || model.model;
        if (!modelId) continue;

        setImportProgress((prev) => ({
          ...prev,
          current: i + 1,
          status: t("importingModelsProgress", { current: i + 1, total: newModels.length }),
          logs: [...prev.logs, t("importingModelById", { modelId })],
        }));

        const result = await persistImportedModel({
          providerId,
          providerStorageAlias,
          model,
          modelAliases,
          handleSetAlias,
        });
        if (!result.ok) {
          if ("skipped" in result && result.skipped) skippedCount += 1;
          else failedCount += 1;
          const reason = "error" in result ? result.error : "skipped";
          console.error(`Error importing model ${modelId}:`, reason);
          const failure = providerText(t, "importModelFailed", "Failed to import {modelId}", {
            modelId,
          });
          setImportProgress((prev) => ({ ...prev, logs: [...prev.logs, `${failure}: ${reason}`] }));
          continue;
        }
        importedCount += 1;
      }

      await fetchAliases();

      const completion = buildImportCompletionUpdate(
        { importedCount, failedCount, skippedCount },
        t
      );
      setImportProgress((prev) => ({
        ...prev,
        phase: completion.phase,
        current: newModels.length,
        status: completion.status,
        error: completion.error,
        logs: [...prev.logs, completion.log],
        importedCount,
      }));

      if (importedCount > 0) {
        setTimeout(() => {
          window.location.reload();
        }, 2000);
      }
    } catch (error) {
      console.log("Error importing models:", error);
      setImportProgress((prev) => ({
        ...prev,
        phase: "error",
        status: t("importFailed"),
        error: error instanceof Error ? error.message : t("unexpectedErrorOccurred"),
      }));
    } finally {
      setImportingModels(false);
    }
  };

  const handleCompatibleImportWithProgress = async (
    connectionId: string,
    mode: "import" | "sync" = "import"
  ) => {
    setShowImportModal(true);
    setImportProgress({
      current: 0,
      total: 0,
      phase: "fetching",
      status: t("fetchingModels"),
      logs: [],
      error: "",
      importedCount: 0,
    });

    try {
      // mode "import" merges/appends; "sync" replaces the available list (used when
      // re-syncing after toggling "import only free models").
      const syncUrl =
        mode === "sync"
          ? `/api/providers/${connectionId}/sync-models`
          : `/api/providers/${connectionId}/sync-models?mode=import`;
      const response = await fetch(syncUrl, {
        method: "POST",
        signal: AbortSignal.timeout(60_000),
      });
      const data = await response.json();
      if (!response.ok) {
        throw new Error(data.error || t("failedImportModels"));
      }

      if (data.freeFilterEmpty) {
        setImportProgress((prev) => ({
          ...prev,
          phase: "done",
          status: t("noFreeModelsFound"),
          logs: [t("noFreeModelsFound")],
          total: 0,
          current: 0,
          importedCount: 0,
        }));
        return;
      }

      const importedModels = Array.isArray(data.importedModels) ? data.importedModels : [];
      const importedCount =
        typeof data.importedCount === "number" ? data.importedCount : importedModels.length;
      const changedCount =
        typeof data.importedChanges?.total === "number"
          ? data.importedChanges.total
          : importedCount;
      const totalChangedCount =
        changedCount +
        (typeof data.customModelChanges?.total === "number" ? data.customModelChanges.total : 0);

      if (importedModels.length === 0) {
        setImportProgress((prev) => ({
          ...prev,
          phase: "done",
          status:
            importedCount > 0
              ? t("importSuccessCount", { count: importedCount })
              : t("noNewModelsAdded"),
          logs: [
            importedCount > 0
              ? t("importDoneCount", { count: importedCount })
              : t("noNewModelsAdded"),
          ],
          importedCount,
        }));
        if (totalChangedCount > 0) {
          setTimeout(() => {
            window.location.reload();
          }, 2000);
        }
        return;
      }

      setImportProgress((prev) => ({
        ...prev,
        phase: "done",
        total: importedModels.length,
        current: importedModels.length,
        status:
          importedCount > 0
            ? t("importSuccessCount", { count: importedCount })
            : t("noNewModelsAdded"),
        logs: [
          t("foundModelsStartingImport", { count: importedModels.length }),
          ...importedModels.map((model: any) =>
            t("importingModelById", { modelId: model.id || model.name || model.model })
          ),
          importedCount > 0
            ? t("importDoneCount", { count: importedCount })
            : t("noNewModelsAdded"),
        ],
        importedCount,
      }));

      if (totalChangedCount > 0) {
        setTimeout(() => {
          window.location.reload();
        }, 2000);
      }
    } catch (error) {
      console.log("Error importing models:", error);
      setImportProgress((prev) => ({
        ...prev,
        phase: "error",
        status: t("importFailed"),
        error: error instanceof Error ? error.message : t("unexpectedErrorOccurred"),
      }));
    }
  };

  const handleToggleAutoSync = async () => {
    if (togglingAutoSync) return;
    if (activeConnections.length === 0) return;
    setTogglingAutoSync(true);
    try {
      const newValue = !isAutoSyncEnabled;
      const activeWithId = activeConnections.filter((conn) => conn.id);
      if (activeWithId.length === 0) return;
      const results = await Promise.allSettled(
        activeWithId.map((conn) =>
          fetch(`/api/providers/${conn.id}`, {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              providerSpecificData: {
                ...(conn.providerSpecificData || {}),
                autoSync: newValue,
              },
            }),
          })
        )
      );
      await fetchConnections();
      const fulfilled = results.filter((r) => r.status === "fulfilled" && r.value.ok).length;
      if (fulfilled === results.length) {
        notify[newValue ? "success" : "info"](
          newValue ? t("autoSyncEnabled") : t("autoSyncDisabled")
        );
      } else if (fulfilled === 0) {
        notify.error(t("autoSyncToggleFailed"));
      } else {
        notify.warning(t("autoSyncPartialFailure"));
      }
    } catch (error) {
      console.error("Error toggling auto-sync:", error);
      notify.error(t("autoSyncToggleFailed"));
    } finally {
      setTogglingAutoSync(false);
    }
  };

  const handleToggleAutoFetchModels = async () => {
    if (togglingAutoFetchModels) return;
    const activeWithId = activeConnections.filter((conn) => conn.id);
    if (activeWithId.length === 0) return;

    setTogglingAutoFetchModels(true);
    try {
      const newValue = !isAutoFetchModelsEnabled;
      const results = await Promise.allSettled(
        activeWithId.map((conn) =>
          fetch(`/api/providers/${conn.id}`, {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              providerSpecificData: {
                ...(conn.providerSpecificData || {}),
                autoFetchModels: newValue,
              },
            }),
          })
        )
      );
      await fetchConnections();
      const fulfilled = results.filter((result) => {
        return result.status === "fulfilled" && result.value.ok;
      }).length;
      if (fulfilled === results.length) {
        notify[newValue ? "success" : "info"](
          newValue
            ? providerText(t, "autoFetchModelsEnabled", "Upstream model auto-fetch enabled")
            : providerText(t, "autoFetchModelsDisabled", "Upstream model auto-fetch disabled")
        );
      } else if (fulfilled === 0) {
        notify.error(
          providerText(
            t,
            "autoFetchModelsToggleFailed",
            "Failed to toggle upstream model auto-fetch"
          )
        );
      } else {
        notify.warning(
          providerText(
            t,
            "autoFetchModelsPartialFailure",
            "Some connections updated, but upstream model auto-fetch was not changed everywhere"
          )
        );
      }
    } catch (error) {
      console.error("Error toggling upstream model auto-fetch:", error);
      notify.error(
        providerText(t, "autoFetchModelsToggleFailed", "Failed to toggle upstream model auto-fetch")
      );
    } finally {
      setTogglingAutoFetchModels(false);
    }
  };

  return {
    importingModels,
    showImportModal,
    importProgress,
    togglingAutoSync,
    togglingAutoFetchModels,
    canImportModels,
    isAutoSyncEnabled,
    isAutoFetchModelsEnabled,
    setShowImportModal,
    setImportProgress,
    handleImportModels,
    handleCompatibleImportWithProgress,
    handleToggleAutoSync,
    handleToggleAutoFetchModels,
  };
}
