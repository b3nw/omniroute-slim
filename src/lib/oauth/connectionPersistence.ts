/**
 * Shared upsert for OAuth provider connections, used by both the authenticated
 * OAuth route (`device-complete`) and the public Codex device-flow completion
 * endpoint. Mirrors the exchange/poll/poll-callback persistence: normalize the
 * display name, compute expiry, match an existing connection by id or email
 * (+ Codex workspaceId) and update it, else create a new one, then sync to Cloud.
 */
import { timingSafeEqual } from "crypto";
import {
  createProviderConnection,
  updateProviderConnection,
  getProviderConnections,
  isCloudEnabled,
} from "@/models";
import { getConsistentMachineId } from "@/shared/utils/machineId";
import { syncToCloud } from "@/lib/cloudSync";

/**
 * Constant-time string comparison to prevent timing-oracle attacks (CWE-208).
 * Handles null/undefined safely and different-length strings.
 */
export function safeEqual(a: string | null | undefined, b: string | null | undefined): boolean {
  if (a == null || b == null) return a === b;
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/**
 * #7737: does this existing Codex connection represent the SAME account as the
 * incoming login? Prefer workspaceId when either side has one (Team plans).
 * When NEITHER side has a workspaceId (Personal-plan logins, or two accounts
 * that both lack a Team workspace), a bare email match is not enough to prove
 * it's the same account — two different ChatGPT accounts can share an email
 * alias. Require chatgptUserId to agree; otherwise treat it as a distinct
 * account so the caller falls through to createProviderConnection (which
 * already does this same disambiguation, added under #6706).
 */
function isSameCodexAccount(
  existingProviderData: Record<string, any> | null | undefined,
  incomingProviderData: Record<string, any> | null | undefined
): boolean {
  const incomingWorkspace = incomingProviderData?.workspaceId;
  const existingWorkspace = existingProviderData?.workspaceId;
  if (incomingWorkspace || existingWorkspace) {
    return safeEqual(existingWorkspace, incomingWorkspace);
  }
  const incomingUserId = incomingProviderData?.chatgptUserId;
  const existingUserId = existingProviderData?.chatgptUserId;
  return Boolean(incomingUserId) && safeEqual(existingUserId, incomingUserId);
}

/**
 * #26: does this existing Claude connection represent the SAME Anthropic identity as
 * the incoming login? Email alone is not enough — one email can be authorized against
 * several Anthropic organizations, and each must stay a distinct connection row.
 * organizationUUID and accountUUID are two-sided disambiguators: a field only decides
 * when at least one side carries it. When neither side carries either UUID, legacy
 * email-only matching applies.
 */
function isSameClaudeAccount(
  existingProviderData: Record<string, unknown> | null | undefined,
  incomingProviderData: Record<string, unknown> | null | undefined
): boolean {
  const existingOrg = nonEmptyString(existingProviderData?.organizationUUID);
  const incomingOrg = nonEmptyString(incomingProviderData?.organizationUUID);
  if ((existingOrg || incomingOrg) && !safeEqual(existingOrg, incomingOrg)) {
    return false;
  }

  const existingAccount = nonEmptyString(existingProviderData?.accountUUID);
  const incomingAccount = nonEmptyString(incomingProviderData?.accountUUID);
  if ((existingAccount || incomingAccount) && !safeEqual(existingAccount, incomingAccount)) {
    return false;
  }

  return true;
}

/**
 * Find the existing OAuth connection (if any) that an incoming token payload
 * should be merged into, shared by every OAuth-completion call site
 * (persistOAuthConnection, and the exchange/poll/poll-callback branches in
 * `src/app/api/oauth/[provider]/[action]/route.ts`). Matches by explicit
 * connectionId first, then by same email + auth type — with Codex requiring
 * workspaceId/chatgptUserId agreement (#7737) and Claude requiring
 * organizationUUID/accountUUID agreement when present (#26) to avoid silently
 * overwriting a different account or organization that merely shares an email.
 */
export class TargetConnectionNotFoundError extends Error {
  readonly connectionId: string;
  readonly provider: string;

  constructor(connectionId: string, provider: string) {
    super(`Target OAuth connection ${connectionId} not found for provider ${provider}`);
    this.name = "TargetConnectionNotFoundError";
    this.connectionId = connectionId;
    this.provider = provider;
  }
}

export function findExistingOAuthConnectionMatch(
  existing: Array<Record<string, any>>,
  provider: string,
  tokenData: Record<string, any>,
  connectionId?: string,
  options?: { strictConnectionId?: boolean }
): Record<string, any> | undefined {
  if (connectionId) {
    const byId = existing.find(
      (c) =>
        Boolean(c.id) &&
        safeEqual(connectionId, c.id) &&
        (!options?.strictConnectionId ||
          (c.authType === "oauth" && (!c.provider || c.provider === provider)))
    );
    if (byId || options?.strictConnectionId) {
      return byId;
    }
  }
  // Email dedup only when the payload actually carries an email. Without this
  // guard `safeEqual(undefined, undefined)` is true, so an email-less payload
  // would false-match the first email-less connection of the provider.
  if (!tokenData.email) return undefined;
  return existing.find((c) => {
    if (!safeEqual(c.email, tokenData.email) || c.authType !== "oauth") return false;
    if (provider === "codex") {
      return isSameCodexAccount(c.providerSpecificData, tokenData.providerSpecificData);
    }
    if (provider === "claude") {
      return isSameClaudeAccount(c.providerSpecificData, tokenData.providerSpecificData);
    }
    return true;
  });
}

/**
 * Build the create payload for a brand-new OAuth connection.
 *
 * #5326: mirror the freshly computed `expiresAt` into `tokenExpiresAt` at creation
 * time. The dashboard token-health badge prefers `tokenExpiresAt` over `expiresAt`
 * (ConnectionRow.tsx: `connection.tokenExpiresAt || connection.expiresAt`). If
 * `tokenExpiresAt` stays null on a freshly created connection, the badge falls back
 * to the original grant clock and can flash a false amber/"Token Expired" until the
 * first background refresh writes both fields together. All refresh paths already
 * persist `expiresAt` and `tokenExpiresAt` in lockstep
 * (tokenHealthCheck onPersist, tokenRefresh.updateProviderCredentials); this makes
 * creation consistent with them.
 */
export function buildOAuthConnectionCreatePayload(
  provider: string,
  tokenData: Record<string, any>,
  expiresAt: string | null,
  degradedProject?: {
    testStatus: "degraded";
    errorCode: string;
    lastErrorType: string;
    lastError: string;
  } | null
) {
  return {
    provider,
    authType: "oauth" as const,
    ...tokenData,
    expiresAt,
    tokenExpiresAt: expiresAt,
    // #11284: degraded when Cloud Code projectId discovery failed at connect
    // time — the row is saved (refresh token stored, request-time bootstrap
    // can self-heal) but visibly NOT active.
    testStatus: degradedProject?.testStatus ?? ("active" as const),
    ...(degradedProject
      ? {
          errorCode: degradedProject.errorCode,
          lastErrorType: degradedProject.lastErrorType,
          lastError: degradedProject.lastError,
        }
      : {}),
  };
}

async function syncToCloudIfEnabled(): Promise<void> {
  try {
    const cloudEnabled = await isCloudEnabled();
    if (!cloudEnabled) return;
    const machineId = await getConsistentMachineId();
    await syncToCloud(machineId);
  } catch (error) {
    console.log("Error syncing to cloud after OAuth:", error);
  }
}

export async function persistOAuthConnection(
  provider: string,
  tokenData: any,
  connectionId?: string,
  options?: { strictConnectionId?: boolean }
) {
  // Normalize: if name is missing, use email or displayName as fallback label.
  if (!tokenData.name && (tokenData.email || tokenData.displayName)) {
    tokenData.name = tokenData.email || tokenData.displayName;
  }

  const expiresAt = tokenData.expiresIn
    ? new Date(Date.now() + tokenData.expiresIn * 1000).toISOString()
    : null;

  let connection: any;
  // A connectionId is an explicit "update THIS connection" signal (token refresh
  // / re-auth of a known connection); honor it even when the payload has no
  // top-level email. Some providers (e.g. GitHub Copilot) keep identity under
  // providerSpecificData, so gating dedup on tokenData.email alone created a
  // duplicate connection on every refresh (#8059).
  if (connectionId || tokenData.email) {
    const existing = await getProviderConnections({ provider });
    const match = findExistingOAuthConnectionMatch(
      existing,
      provider,
      tokenData,
      connectionId,
      options
    );
    const matchId = typeof match?.id === "string" ? match.id : null;
    if (matchId) {
      connection = await updateProviderConnection(matchId, {
        ...tokenData,
        expiresAt,
        testStatus: "active",
        isActive: true,
      });
    }
  }
  if (!connection) {
    if (options?.strictConnectionId && connectionId) {
      throw new TargetConnectionNotFoundError(connectionId, provider);
    }
    connection = await createProviderConnection(
      buildOAuthConnectionCreatePayload(provider, tokenData, expiresAt)
    );
  }

  await syncToCloudIfEnabled();
  return connection;
}
