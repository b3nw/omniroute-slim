import type { EmbeddingProvider } from "@omniroute/open-sse/config/embeddingRegistry.ts";
import {
  checkAndRefreshToken,
  refreshCopilotToken,
  updateProviderCredentials,
} from "@/sse/services/tokenRefresh";
import * as log from "@/sse/utils/logger";
import { parseTokenExpiryMs } from "@/lib/tokenHealthCheckExpiry";

type CredentialRecord = Record<string, unknown>;

export interface CopilotEmbeddingTokenDeps {
  checkAndRefreshToken: (provider: string, credentials: CredentialRecord) => Promise<unknown>;
  refreshCopilotToken: (
    accessToken: string,
    credentials: CredentialRecord
  ) => Promise<{ token?: string; expiresAt?: unknown } | null | undefined>;
  updateProviderCredentials: (connectionId: string, update: CredentialRecord) => Promise<unknown>;
}

const defaultDeps: CopilotEmbeddingTokenDeps = {
  checkAndRefreshToken,
  refreshCopilotToken,
  updateProviderCredentials,
};

function asRecord(value: unknown): CredentialRecord {
  return value && typeof value === "object" ? (value as CredentialRecord) : {};
}

function storedCopilotToken(credentials: CredentialRecord): string | null {
  const top = credentials.copilotToken;
  if (typeof top === "string" && top.trim()) return top.trim();
  const nested = asRecord(credentials.providerSpecificData).copilotToken;
  return typeof nested === "string" && nested.trim() ? nested.trim() : null;
}

function pickCopilotTokenExpiry(credentials: CredentialRecord): unknown {
  const nested = asRecord(credentials.providerSpecificData).copilotTokenExpiresAt;
  if (nested !== undefined && nested !== null && nested !== "") return nested;
  const top = credentials.copilotTokenExpiresAt;
  if (top !== undefined && top !== null && top !== "") return top;
  return undefined;
}

/**
 * A stored copilotToken is usable unless its recorded expiry (Unix seconds,
 * Unix ms or ISO-8601; nested first, then top level) has passed or cannot be
 * parsed. A token with no recorded expiry is trusted, like GithubExecutor does.
 */
export function hasUsableCopilotToken(credentials: CredentialRecord, nowMs = Date.now()): boolean {
  if (!storedCopilotToken(credentials)) return false;
  const rawExpiry = pickCopilotTokenExpiry(credentials);
  if (rawExpiry === undefined) return true;
  return parseTokenExpiryMs(rawExpiry) > nowMs;
}

/** Drop a known-expired copilotToken so the handler answers 401 instead of sending it. */
function withoutCopilotToken(credentials: CredentialRecord): CredentialRecord {
  if (!storedCopilotToken(credentials)) return credentials;
  const { copilotToken: _top, ...rest } = credentials;
  const { copilotToken: _nested, ...providerSpecificData } = asRecord(
    credentials.providerSpecificData
  );
  return { ...rest, providerSpecificData };
}

/**
 * GitHub Copilot embeddings authenticate with the short-lived `copilotToken`
 * (about 30 min) exchanged from the GitHub OAuth token, never the OAuth token
 * itself. Chat keeps it fresh through its executor; embeddings have no executor,
 * so this runs the same lifecycle before dispatch: `checkAndRefreshToken`
 * renews an expiring token, and a connection whose token is missing or still
 * expired (never chatted, or the renewal failed) gets one from the Copilot
 * token endpoint. Both paths persist the token on the connection. Any other
 * provider passes through untouched. When no usable token can be obtained, an
 * expired one is stripped so the handler fails with 401 rather than sending it.
 */
export async function ensureCopilotEmbeddingToken<T>(
  providerConfig: Pick<EmbeddingProvider, "tokenField"> | null | undefined,
  provider: string,
  credentials: T,
  deps: CopilotEmbeddingTokenDeps = defaultDeps
): Promise<T> {
  if (providerConfig?.tokenField !== "copilotToken" || !credentials) return credentials;
  if (typeof credentials !== "object") return credentials;

  let current = credentials as unknown as CredentialRecord;
  const usableOrStripped = () =>
    (hasUsableCopilotToken(current) ? current : withoutCopilotToken(current)) as T;
  try {
    current = asRecord(await deps.checkAndRefreshToken(provider, current));
    if (hasUsableCopilotToken(current)) return current as T;

    const accessToken = current.accessToken;
    if (typeof accessToken !== "string" || !accessToken) return usableOrStripped();
    const minted = await deps.refreshCopilotToken(accessToken, current);
    if (!minted?.token) return usableOrStripped();

    const providerSpecificData = {
      ...asRecord(current.providerSpecificData),
      copilotToken: minted.token,
      copilotTokenExpiresAt: minted.expiresAt,
    };
    if (typeof current.connectionId === "string" && current.connectionId) {
      await deps.updateProviderCredentials(current.connectionId, { providerSpecificData });
    }
    return {
      ...current,
      copilotToken: minted.token,
      copilotTokenExpiresAt: minted.expiresAt,
      providerSpecificData,
    } as T;
  } catch (error) {
    log.warn("EMBED", `Copilot token refresh failed for ${provider}: ${String(error)}`);
    return usableOrStripped();
  }
}
