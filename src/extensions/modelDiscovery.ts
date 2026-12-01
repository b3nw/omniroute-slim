/** Model row returned by an extension discovery handler (persisted like any discovered model). */
export type DiscoveredModel = Record<string, unknown> & { id: string };

/** Context passed to an extension-provided live model discovery handler. */
export type ModelDiscoveryContext = {
  provider: string;
  connectionId: string;
  /** True when the caller bypasses caches (`?refresh=true`). */
  forceRefresh: boolean;
  /** Proxy-aware, public-only outbound fetch for catalog requests. */
  fetch: typeof fetch;
};

export type ModelDiscoveryExtension = {
  /**
   * Live model catalog for the provider. Return null (or an empty list) when the
   * source is unavailable; core then falls back to the cached or local catalog.
   */
  discoverModels: (context: ModelDiscoveryContext) => Promise<DiscoveredModel[] | null>;
  /** Populate a connection's discovered models right after it is connected via OAuth. */
  syncOnConnect?: boolean;
  /** Models persisted on connect when live discovery returns nothing. */
  fallbackModels?: () => DiscoveredModel[];
};

/**
 * Extension point: live model discovery handlers, keyed by provider ID.
 *
 * Empty in public builds. Out-of-tree builds may replace this module; a
 * provider listed here is discovered through its handler by
 * GET /api/providers/[id]/models and, with `syncOnConnect`, on OAuth connect.
 */
export const privateModelDiscovery: Record<string, ModelDiscoveryExtension> = {};
