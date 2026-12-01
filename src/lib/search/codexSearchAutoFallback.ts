import { isFeatureFlagEnabled } from "@/shared/utils/featureFlags";
import { isModelLocked } from "@omniroute/open-sse/services/accountFallback.ts";

/**
 * #17933: `codex-search` spends the ChatGPT subscription quota of a connected Codex
 * account. An operator who connected Codex only for chat must not start paying for
 * search silently, so automatic selection (last-resort primary pick and failover
 * alternate) is opt-in behind this flag. An explicit `provider: "codex-search"`
 * request is never affected.
 */
export const CODEX_SEARCH_AUTO_FALLBACK_FLAG = "CODEX_SEARCH_AUTO_FALLBACK_ENABLED";

const CODEX_SEARCH_PROVIDER_ID = "codex-search";
const MAX_BACKOFF_SKIP_ATTEMPTS = 64;

export function isCodexSearchAutoFallbackEnabled(): boolean {
  try {
    return isFeatureFlagEnabled(CODEX_SEARCH_AUTO_FALLBACK_FLAG);
  } catch {
    // Unreadable flag store fails closed: never spend subscription quota implicitly.
    return false;
  }
}

/**
 * True when `credentials` would run `codex-search` on a connection that is in its
 * search-scoped backoff. The lock key (codex-search + connection + "web_search")
 * never cools the Codex chat scope, so chat keeps using the same account.
 */
export function isCodexSearchBackedOff(providerId: string, credentials: unknown): boolean {
  if (providerId !== CODEX_SEARCH_PROVIDER_ID || !credentials) return false;
  const connectionId = (credentials as { connectionId?: unknown }).connectionId;
  return (
    typeof connectionId === "string" &&
    isModelLocked(CODEX_SEARCH_PROVIDER_ID, connectionId, "web_search")
  );
}

/**
 * Repeatedly asks `select` for credentials while excluding any Codex connection
 * currently in its search-scoped backoff, so a cooled sibling does not block a
 * healthy sibling under fill-first selection. Bounded and cycle-safe.
 */
export async function selectUnbackedOffSearchCredentials<T>(
  searchProviderId: string,
  select: (excludeConnectionIds: string[]) => Promise<T | null>,
  isTerminalResult?: (candidate: T) => boolean
): Promise<T | null> {
  const excluded = new Set<string>();
  for (let attempt = 0; attempt < MAX_BACKOFF_SKIP_ATTEMPTS; attempt++) {
    const candidate = await select(excluded.size > 0 ? Array.from(excluded) : []);
    if (!candidate) return null;
    if (isTerminalResult?.(candidate)) return candidate;
    if (!isCodexSearchBackedOff(searchProviderId, candidate)) {
      return candidate;
    }
    const connectionId = (candidate as { connectionId?: unknown }).connectionId;
    if (typeof connectionId !== "string" || !connectionId || excluded.has(connectionId)) {
      return null;
    }
    excluded.add(connectionId);
  }
  return null;
}

/**
 * Order the fallback-only providers an automatic search may try. With the flag off
 * `codex-search` is dropped; with it on, it is tried first (a credentialed last
 * resort ahead of the keyless ones). `compare` orders the rest; the sort is stable,
 * so omitting it keeps the input order.
 */
export function orderAutoSearchFallbacks<T extends { id: string }>(
  providers: readonly T[],
  compare?: (a: T, b: T) => number
): T[] {
  if (!isCodexSearchAutoFallbackEnabled()) {
    const rest = providers.filter((provider) => provider.id !== CODEX_SEARCH_PROVIDER_ID);
    return compare ? rest.sort(compare) : rest;
  }
  const codexFirst = (a: T, b: T) =>
    Number(b.id === CODEX_SEARCH_PROVIDER_ID) - Number(a.id === CODEX_SEARCH_PROVIDER_ID);
  return [...providers].sort((a, b) => codexFirst(a, b) || (compare ? compare(a, b) : 0));
}
