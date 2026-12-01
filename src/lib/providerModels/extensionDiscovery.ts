import { privateModelDiscovery, type ModelDiscoveryExtension } from "@/extensions/modelDiscovery";
import { SAFE_OUTBOUND_FETCH_PRESETS, safeOutboundFetch } from "@/shared/network/safeOutboundFetch";
import { persistDiscoveredModels } from "./modelDiscovery";

/** Discovery handler registered through src/extensions/modelDiscovery.ts, if any. */
export function getModelDiscoveryExtension(provider: string): ModelDiscoveryExtension | null {
  return Object.hasOwn(privateModelDiscovery, provider) ? privateModelDiscovery[provider] : null;
}

/** Outbound fetch handed to extension handlers: public-only guard, provider proxy. */
export function createExtensionDiscoveryFetch(proxyConfig: unknown): typeof fetch {
  return ((url: string | URL, init?: RequestInit) =>
    safeOutboundFetch(url, {
      ...SAFE_OUTBOUND_FETCH_PRESETS.modelsDiscovery,
      guard: "public-only",
      proxyConfig,
      ...init,
    })) as typeof fetch;
}

/**
 * Persist an extension provider's catalog on a freshly connected account so it
 * lists models before the first manual refresh. No-op unless the extension
 * opts in with `syncOnConnect`.
 */
export async function syncExtensionModelsOnConnect(
  provider: string,
  connectionId: string | undefined,
  proxyConfig?: unknown
): Promise<void> {
  const extension = getModelDiscoveryExtension(provider);
  if (!extension?.syncOnConnect || !connectionId) return;

  const liveModels = await extension.discoverModels({
    provider,
    connectionId,
    forceRefresh: false,
    fetch: createExtensionDiscoveryFetch(proxyConfig),
  });
  const models =
    liveModels && liveModels.length > 0 ? liveModels : (extension.fallbackModels?.() ?? []);
  if (models.length > 0) await persistDiscoveredModels(provider, connectionId, models);
}
