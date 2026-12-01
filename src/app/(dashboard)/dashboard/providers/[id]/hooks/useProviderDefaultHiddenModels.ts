"use client";

/**
 * Provider-level "hide new models by default" toggle state. Reads and writes the
 * `providerDefaultHiddenModels` settings map (canonical provider id keys) with
 * optimistic concurrency: PATCH carries `expectedRevision`, and one 409
 * (SETTINGS_REVISION_CONFLICT) triggers a re-fetch and a single retry.
 */

import { useCallback, useEffect, useState } from "react";
import { useNotificationStore } from "@/store/notificationStore";
import { getProviderAlias, resolveProviderId } from "@/shared/constants/providers";
import {
  isProviderDefaultHiddenModelsEnabled,
  readProviderDefaultHiddenModelsMap,
  type ProviderDefaultHiddenModelsMap,
} from "@/shared/utils/providerDefaultHiddenModels";
import { providerText, type ProviderMessageTranslator } from "../providerPageHelpers";

interface SettingsSnapshot {
  map: ProviderDefaultHiddenModelsMap;
  revision: number;
  enabled: boolean;
}

async function loadSettingsSnapshot(providerId: string): Promise<SettingsSnapshot> {
  const res = await fetch("/api/settings", { cache: "no-store" });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = (await res.json()) as Record<string, unknown>;
  return {
    map: readProviderDefaultHiddenModelsMap(data),
    revision: typeof data.settingsRevision === "number" ? data.settingsRevision : 0,
    enabled: isProviderDefaultHiddenModelsEnabled(data, providerId),
  };
}

/** Next map keyed by the canonical id only; disabled providers are omitted. */
export function buildNextDefaultHiddenMap(
  current: ProviderDefaultHiddenModelsMap,
  providerId: string,
  enabled: boolean
): ProviderDefaultHiddenModelsMap {
  const canonicalId = resolveProviderId(providerId);
  const next = { ...current };
  for (const key of [canonicalId, getProviderAlias(canonicalId), providerId]) delete next[key];
  if (enabled) next[canonicalId] = true;
  return next;
}

export function useProviderDefaultHiddenModels(providerId: string, t: ProviderMessageTranslator) {
  const notify = useNotificationStore();
  const [isEnabled, setIsEnabled] = useState(false);
  const [isLoading, setIsLoading] = useState(true);
  const [isToggling, setIsToggling] = useState(false);

  useEffect(() => {
    // "__noop__" callers (branches where the toggle is never rendered) skip the
    // /api/settings fetch entirely — keeps the no-fetch contract for compatible
    // and passthrough provider pages.
    if (providerId === "__noop__") {
      setIsEnabled(false);
      setIsLoading(false);
      return;
    }
    let cancelled = false;
    // Never show the previous provider's state while this one loads (or if it fails).
    setIsEnabled(false);
    setIsLoading(true);
    loadSettingsSnapshot(providerId)
      .then((snapshot) => {
        if (!cancelled) setIsEnabled(snapshot.enabled);
      })
      .catch(() => {
        // Settings unavailable: keep the toggle at its default (off).
      })
      .finally(() => {
        if (!cancelled) setIsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [providerId]);

  const toggleDefaultHidden = useCallback(async () => {
    // A click before the initial load settles would flip stale local state.
    if (isToggling || isLoading) return;
    const nextValue = !isEnabled;
    setIsToggling(true);
    setIsEnabled(nextValue);
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        const snapshot = await loadSettingsSnapshot(providerId);
        const res = await fetch("/api/settings", {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            providerDefaultHiddenModels: buildNextDefaultHiddenMap(
              snapshot.map,
              providerId,
              nextValue
            ),
            expectedRevision: snapshot.revision,
          }),
        });
        if (res.status === 409 && attempt === 0) continue;
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        notify.success(
          nextValue
            ? providerText(
                t,
                "defaultHiddenModelsEnabled",
                "New models will be hidden by default for this provider"
              )
            : providerText(
                t,
                "defaultHiddenModelsDisabled",
                "New models will be visible by default for this provider"
              )
        );
        return;
      }
    } catch (error) {
      console.error("Error updating provider default-hidden models setting:", error);
      setIsEnabled(!nextValue);
      notify.error(
        providerText(t, "defaultHiddenModelsError", "Failed to update default hidden setting")
      );
    } finally {
      setIsToggling(false);
    }
  }, [isEnabled, isLoading, isToggling, notify, providerId, t]);

  return { isEnabled, isLoading, isToggling, toggleDefaultHidden };
}
