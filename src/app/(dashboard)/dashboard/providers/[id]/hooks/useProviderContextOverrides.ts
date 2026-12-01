"use client";
/**
 * Context-window overrides of one provider (#14337): read from
 * GET /api/provider-models (`modelContextOverrides`) and saved through the PUT
 * `contextWindowOverride` field. Used by ProviderModelsSection for catalog rows.
 *
 * `providerKey` must be the canonical provider id (or the compatible node id):
 * that is the key the capability resolver reads `model_context_overrides` by.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { useNotificationStore } from "@/store/notificationStore";
import { formatProviderModelsErrorResponse, providerText } from "../providerPageHelpers";

type Translator = (key: string, values?: Record<string, unknown>) => string;

export type ProviderContextOverridesStatus = "loading" | "loaded" | "error";

export type ProviderContextOverridesChangeSource = "catalog-models" | "custom-models";

export interface ProviderContextOverridesChangeEvent {
  providerId: string;
  source: ProviderContextOverridesChangeSource;
  overrides?: Record<string, number>;
}

type ProviderContextOverridesListener = (event: ProviderContextOverridesChangeEvent) => void;

const contextOverridesListeners = new Map<string, Set<ProviderContextOverridesListener>>();

export function subscribeProviderContextOverridesChanged(
  providerId: string,
  listener: ProviderContextOverridesListener
): () => void {
  let listeners = contextOverridesListeners.get(providerId);
  if (!listeners) {
    listeners = new Set();
    contextOverridesListeners.set(providerId, listeners);
  }
  listeners.add(listener);
  return () => {
    const current = contextOverridesListeners.get(providerId);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) {
      contextOverridesListeners.delete(providerId);
    }
  };
}

export function notifyProviderContextOverridesChanged(
  providerId: string,
  source: ProviderContextOverridesChangeSource,
  overrides?: Record<string, number>
): void {
  const listeners = contextOverridesListeners.get(providerId);
  if (!listeners || listeners.size === 0) return;
  const event: ProviderContextOverridesChangeEvent = { providerId, source, overrides };
  for (const listener of [...listeners]) {
    listener(event);
  }
}

export function buildContextOverridesMap(rows: unknown): Record<string, number> {
  const next: Record<string, number> = {};
  if (!Array.isArray(rows)) return next;
  for (const row of rows) {
    const id = typeof row?.modelId === "string" ? row.modelId : null;
    const value = row?.contextWindowOverride;
    if (id && typeof value === "number") next[id] = value;
  }
  return next;
}

// Fetch + parse kept out of the hook so the mount effect sets state only after
// the await — the shape the set-state-in-effect rule requires.
export async function fetchProviderContextOverrides(
  providerId: string
): Promise<Record<string, number> | null> {
  try {
    const res = await fetch(`/api/provider-models?provider=${encodeURIComponent(providerId)}`, {
      cache: "no-store",
    });
    if (!res.ok) return null;
    const data = await res.json();
    if (!Array.isArray(data?.modelContextOverrides)) return null;
    return buildContextOverridesMap(data.modelContextOverrides);
  } catch {
    // A failed or malformed read leaves overrides unloaded so the UI never
    // mistakes unknown state for a confirmed empty map.
    return null;
  }
}

async function putProviderContextOverride(
  providerKey: string,
  modelId: string,
  value: number | null,
  t: Translator
): Promise<void> {
  const res = await fetch("/api/provider-models", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      provider: providerKey,
      modelId,
      // #4125 semantics, unchanged: a number sets the override, null clears
      // it and the model falls back to the discovered/catalog value.
      contextWindowOverride: value,
    }),
  });
  if (!res.ok) {
    const detail = await formatProviderModelsErrorResponse(res);
    throw new Error(
      detail ||
        providerText(t, "failedSaveModelEndpointSettings", "Failed to save model endpoint settings")
    );
  }
}

export interface UseProviderContextOverridesOptions {
  enabled?: boolean;
  /** Parent `modelMeta` from `useProviderModels` so catalog overrides stay in
   *  sync whenever parent metadata refreshes (e.g. CustomModelsSection edits). */
  modelMeta?: {
    customModels?: Array<{ id?: string; contextWindowOverride?: number | null }>;
    modelContextOverrides?: Array<{ modelId?: string; contextWindowOverride?: number | null }>;
  };
  /** Called after a persisted PUT so parent `modelMeta` stays consistent. */
  onSaved?: () => Promise<void> | void;
}

function getModelMetaSyncSignature(
  modelMeta: UseProviderContextOverridesOptions["modelMeta"]
): string {
  if (!modelMeta) return "";
  if (Array.isArray(modelMeta.modelContextOverrides)) {
    return `overrides:${JSON.stringify(
      modelMeta.modelContextOverrides.map((row) => [
        row?.modelId ?? "",
        row?.contextWindowOverride ?? null,
      ])
    )}`;
  }
  if (Array.isArray(modelMeta.customModels)) {
    return `custom:${JSON.stringify(
      modelMeta.customModels.map((row) => [row?.id ?? "", row?.contextWindowOverride ?? null])
    )}`;
  }
  return "";
}

interface ProviderContextOverridesState {
  providerKey: string;
  overrides: Record<string, number>;
  status: ProviderContextOverridesStatus;
}

function useSyncOverridesFromModelMeta(
  enabled: boolean,
  providerKey: string,
  modelMeta: UseProviderContextOverridesOptions["modelMeta"],
  applyOverrides: (targetProviderKey: string, next: Record<string, number> | null) => void
) {
  const metaSignature = getModelMetaSyncSignature(modelMeta);
  const prevProviderKeyRef = useRef(providerKey);
  const prevMetaSignatureRef = useRef(metaSignature);
  const metaOverrides = modelMeta?.modelContextOverrides;

  useEffect(() => {
    if (!enabled) return;
    const providerChanged = prevProviderKeyRef.current !== providerKey;
    const metaChanged = prevMetaSignatureRef.current !== metaSignature;
    if (!providerChanged && !metaChanged) return;
    prevProviderKeyRef.current = providerKey;
    prevMetaSignatureRef.current = metaSignature;
    let cancelled = false;
    const sync = async () => {
      if (Array.isArray(metaOverrides)) {
        await Promise.resolve();
        if (!cancelled) applyOverrides(providerKey, buildContextOverridesMap(metaOverrides));
        return;
      }
      if (providerChanged) return;
      const next = await fetchProviderContextOverrides(providerKey);
      if (!cancelled) applyOverrides(providerKey, next);
    };
    void sync();
    return () => {
      cancelled = true;
    };
  }, [enabled, providerKey, metaSignature, metaOverrides, applyOverrides]);
}

function isValidContextWindowOverrideValue(value: number | null): boolean {
  return value === null || (typeof value === "number" && Number.isSafeInteger(value) && value > 0);
}

function formatSaveContextOverrideError(e: unknown, t: Translator): string {
  return e instanceof Error && e.message
    ? e.message
    : providerText(t, "failedSaveModelEndpointSettings", "Failed to save model endpoint settings");
}

export function useProviderContextOverrides(
  providerKey: string,
  t: Translator,
  options: UseProviderContextOverridesOptions = {}
) {
  const enabled = options.enabled !== false;
  const { modelMeta, onSaved } = options;
  const notify = useNotificationStore();
  const [overridesState, setOverridesState] = useState<ProviderContextOverridesState>(() =>
    Array.isArray(modelMeta?.modelContextOverrides)
      ? {
          providerKey,
          overrides: buildContextOverridesMap(modelMeta.modelContextOverrides),
          status: "loaded",
        }
      : {
          providerKey,
          overrides: {},
          status: "loading",
        }
  );
  const [savingContextModelId, setSavingContextModelId] = useState<string | null>(null);

  const applyOverrides = useCallback(
    (targetProviderKey: string, next: Record<string, number> | null) => {
      setOverridesState((prev) => {
        if (next !== null) {
          return { providerKey: targetProviderKey, overrides: next, status: "loaded" };
        }
        if (prev.providerKey === targetProviderKey && prev.status === "loaded") {
          return prev;
        }
        return { providerKey: targetProviderKey, overrides: {}, status: "error" };
      });
    },
    []
  );

  const hasMetaOverrides = Array.isArray(modelMeta?.modelContextOverrides);
  const isCurrentProvider = overridesState.providerKey === providerKey;
  const contextOverrides = isCurrentProvider
    ? overridesState.overrides
    : hasMetaOverrides
      ? buildContextOverridesMap(modelMeta.modelContextOverrides)
      : {};
  const contextOverridesStatus: ProviderContextOverridesStatus = isCurrentProvider
    ? overridesState.status
    : hasMetaOverrides
      ? "loaded"
      : "loading";
  const contextOverridesLoaded = contextOverridesStatus === "loaded";

  const loadContextOverrides = useCallback(async () => {
    const next = await fetchProviderContextOverrides(providerKey);
    applyOverrides(providerKey, next);
    return next;
  }, [providerKey, applyOverrides]);

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    void fetchProviderContextOverrides(providerKey).then((next) => {
      if (!cancelled) applyOverrides(providerKey, next);
    });
    return () => {
      cancelled = true;
    };
  }, [providerKey, enabled, applyOverrides]);

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    const unsubscribe = subscribeProviderContextOverridesChanged(providerKey, (event) => {
      if (event.source === "catalog-models") return;
      if (event.overrides) {
        applyOverrides(providerKey, event.overrides);
      } else {
        void fetchProviderContextOverrides(providerKey).then((next) => {
          if (!cancelled) applyOverrides(providerKey, next);
        });
      }
    });
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [providerKey, enabled, applyOverrides]);

  useSyncOverridesFromModelMeta(enabled, providerKey, modelMeta, applyOverrides);

  const saveContextWindowOverride = useCallback(
    async (modelId: string, value: number | null): Promise<boolean> => {
      if (!contextOverridesLoaded) {
        notify.error(
          providerText(
            t,
            "failedSaveModelEndpointSettings",
            "Failed to save model endpoint settings"
          )
        );
        return false;
      }
      // Reject NaN, Infinity, non-safe integers, and non-positive values so
      // JSON.stringify can never coerce them into null and delete an override.
      if (!isValidContextWindowOverrideValue(value)) {
        notify.error(t("contextWindowOverrideInvalid"));
        return false;
      }
      setSavingContextModelId(modelId);
      try {
        await putProviderContextOverride(providerKey, modelId, value, t);
        const next = await loadContextOverrides();
        notifyProviderContextOverridesChanged(providerKey, "catalog-models", next ?? undefined);
        try {
          await onSaved?.();
        } catch {
          /* refresh failure is non-critical — override was already saved */
        }
        notify.success(
          providerText(t, "savedModelEndpointSettings", "Saved model endpoint settings")
        );
        return true;
      } catch (e) {
        console.error("Failed to save context window override:", e);
        notify.error(formatSaveContextOverrideError(e, t));
        return false;
      } finally {
        setSavingContextModelId(null);
      }
    },
    [providerKey, contextOverridesLoaded, loadContextOverrides, onSaved, notify, t]
  );

  return {
    contextOverrides,
    contextOverridesStatus,
    contextOverridesLoaded,
    savingContextModelId,
    saveContextWindowOverride,
  };
}
