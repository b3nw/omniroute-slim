/**
 * Extension point: additional OAuth connection-test configs, keyed by
 * provider ID.
 *
 * Empty in public builds. Out-of-tree builds may replace this module; entries
 * are merged into OAUTH_TEST_CONFIG.
 */
export const privateOAuthTestConfig: Record<string, any> = {};
