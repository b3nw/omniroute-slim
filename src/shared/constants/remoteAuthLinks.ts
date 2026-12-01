/**
 * Client-safe capability list for providers that support shareable, single-use
 * public remote auth links (`/connect/{provider}/{token}`).
 *
 * Intentionally has ZERO Node-only imports so both API routes and client
 * dashboard components share a single source of truth.
 */
export const REMOTE_LINK_CAPABLE_PROVIDERS = new Set<string>(["codex", "claude"]);

export function supportsRemoteAuthLink(providerId: string | null | undefined): boolean {
  return typeof providerId === "string" && REMOTE_LINK_CAPABLE_PROVIDERS.has(providerId);
}
