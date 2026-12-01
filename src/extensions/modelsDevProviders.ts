/**
 * Extension point: additional models.dev provider ID → OmniRoute provider
 * IDs/aliases that should receive its pricing and capability data.
 *
 * Empty in public builds. Out-of-tree builds may replace this module; entries
 * are appended to MODELS_DEV_PROVIDER_MAP (never replacing built-in targets).
 */
export const privateModelsDevProviderMap: Record<string, string[]> = {};
