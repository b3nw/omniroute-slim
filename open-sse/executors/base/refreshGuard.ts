import {
  createConnectionCasGuard,
  getActiveCasGuard,
  getConnectionCredentialGeneration,
  isSupersededRefreshResult,
  isUnrecoverableRefreshError,
  runSerializedConnectionWrite,
  runWithCasGuard,
} from "../../services/tokenRefresh.ts";
import { wasRefreshTokenRotated } from "../../services/refreshSerializer.ts";

type JsonRecord = Record<string, unknown>;

export type RefreshGuardCredentials = {
  accessToken?: string;
  refreshToken?: string;
  apiKey?: string;
  email?: string | null;
  projectId?: string | null;
  expiresAt?: string;
  connectionId?: string;
  maxConcurrent?: number | null;
  providerSpecificData?: JsonRecord;
  requestEndpointPath?: string;
};

type GuardLog = {
  warn?: (tag: string, message: string) => void;
} | null;

type RefreshCallback = (
  newCredentials: Partial<RefreshGuardCredentials> & Record<string, unknown>
) => Promise<void> | void;

export type RefreshGuardContext = {
  connectionId: string;
  attemptedRefreshToken: string | null;
  startGen: number;
  casGuard: ReturnType<typeof createConnectionCasGuard>;
};

export function createRefreshGuardContext(
  credentials?: RefreshGuardCredentials | null
): RefreshGuardContext {
  const connectionId =
    typeof credentials?.connectionId === "string" ? credentials.connectionId.trim() : "";
  const attemptedRefreshToken =
    typeof credentials?.refreshToken === "string" ? credentials.refreshToken : null;
  const startGen = connectionId ? getConnectionCredentialGeneration(connectionId) : 0;
  const casGuard = getActiveCasGuard()
    ? null
    : createConnectionCasGuard(connectionId, attemptedRefreshToken);
  return { connectionId, attemptedRefreshToken, startGen, casGuard };
}

export async function runWithOptionalCasGuard<T>(
  ctx: RefreshGuardContext,
  fn: () => Promise<T>
): Promise<T> {
  return runWithCasGuard(ctx.casGuard, fn);
}

export async function reloadLatestCredentialsIfNewer<T extends RefreshGuardCredentials>(
  connectionId: string,
  credentials: T
): Promise<T> {
  if (!connectionId) return credentials;
  try {
    const { getProviderConnectionById } = await import("@/lib/db/providers");
    const latest = await getProviderConnectionById(connectionId);
    if (
      latest &&
      typeof latest.accessToken === "string" &&
      latest.accessToken.length > 0 &&
      (latest.refreshToken !== credentials.refreshToken ||
        latest.accessToken !== credentials.accessToken)
    ) {
      return {
        ...credentials,
        accessToken: latest.accessToken,
        ...(typeof latest.refreshToken === "string" && latest.refreshToken.length > 0
          ? { refreshToken: latest.refreshToken }
          : {}),
        ...(typeof latest.expiresAt === "string" && latest.expiresAt.length > 0
          ? { expiresAt: latest.expiresAt }
          : {}),
        ...(latest.providerSpecificData && typeof latest.providerSpecificData === "object"
          ? { providerSpecificData: latest.providerSpecificData as JsonRecord }
          : {}),
      };
    }
  } catch {
    // Best-effort reload — fall back to caller credentials if DB is unreadable.
  }
  return credentials;
}

async function isConnectionFallbackSuperseded(ctx: RefreshGuardContext): Promise<boolean> {
  if (!ctx.connectionId) return false;
  if (getConnectionCredentialGeneration(ctx.connectionId) !== ctx.startGen) return true;
  const guard =
    ctx.casGuard ??
    getActiveCasGuard() ??
    createConnectionCasGuard(ctx.connectionId, ctx.attemptedRefreshToken);
  if (!guard?.expectedRefreshToken) return false;
  try {
    return wasRefreshTokenRotated(guard.expectedRefreshToken, await guard.reread());
  } catch {
    return false;
  }
}

export async function handleProactiveRefreshFallback<T extends RefreshGuardCredentials>(params: {
  provider: string;
  credentials: T;
  refreshed: Partial<RefreshGuardCredentials> & Record<string, unknown>;
  ctx: RefreshGuardContext;
  onCredentialsRefreshed?: RefreshCallback;
  log?: GuardLog;
}): Promise<T> {
  const { provider, credentials, refreshed, ctx, onCredentialsRefreshed, log } = params;

  if (isUnrecoverableRefreshError(refreshed)) {
    const refreshCode = refreshed.code;
    log?.warn?.(
      "TOKEN",
      `${provider.toUpperCase()} | proactive refresh returned unrecoverable sentinel (code=${String(refreshCode ?? "unknown")}); keeping stale credentials, deferring to reactive path.`
    );
    return credentials;
  }

  if (isSupersededRefreshResult(refreshed)) {
    log?.warn?.(
      "TOKEN",
      `${provider.toUpperCase()} | proactive refresh result was superseded by concurrent update; skipping persist.`
    );
    return await reloadLatestCredentialsIfNewer(ctx.connectionId, credentials);
  }

  if (typeof refreshed.error === "string") {
    return credentials;
  }

  let superseded = false;
  if (ctx.connectionId) {
    await runSerializedConnectionWrite(ctx.connectionId, async () => {
      superseded = await isConnectionFallbackSuperseded(ctx);
      if (!superseded && onCredentialsRefreshed) {
        await onCredentialsRefreshed(refreshed);
      }
    });
  } else if (onCredentialsRefreshed) {
    await onCredentialsRefreshed(refreshed);
  }

  if (superseded) {
    log?.warn?.(
      "TOKEN",
      `${provider.toUpperCase()} | fallback persist skipped after concurrent credential update.`
    );
    return await reloadLatestCredentialsIfNewer(ctx.connectionId, credentials);
  }

  return {
    ...credentials,
    ...refreshed,
  };
}
