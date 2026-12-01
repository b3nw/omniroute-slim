/**
 * Extension point: additional OAuth provider UI catalog metadata, keyed by
 * provider ID.
 *
 * Empty in public builds. Out-of-tree builds may replace this module; entries
 * are merged into OAUTH_PROVIDERS.
 */
export const privateOAuthMetadata: Record<string, any> = {};
