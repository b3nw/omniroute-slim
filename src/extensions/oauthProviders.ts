/**
 * Extension point: additional OAuth provider handlers, keyed by provider ID.
 *
 * Empty in public builds. Out-of-tree builds may replace this module; entries
 * are merged into the OAuth PROVIDERS map.
 */
export const privateOAuthProviders: Record<string, any> = {};
