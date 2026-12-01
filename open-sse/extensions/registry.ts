import type { RegistryEntry } from "../config/providers/shared.ts";

/**
 * Extension point: additional provider registry entries.
 *
 * Empty in public builds. Out-of-tree builds may replace this module to
 * register extra providers; entries are merged into REGISTRY keyed by `id`.
 */
export const privateRegistryEntries: readonly RegistryEntry[] = [];
