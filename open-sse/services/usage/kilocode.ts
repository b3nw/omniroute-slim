/**
 * usage/kilocode.ts — Kilo Code account credit balance (informational only).
 *
 * Kilo Code (Kilo Gateway) exposes the account credit balance to the same OAuth
 * bearer token the device-auth flow already stores on the connection:
 *   GET https://api.kilo.ai/api/profile/balance
 *   Authorization: Bearer <oauth-access-token>
 *   → { "balance": number, "isDepleted"?: boolean }   (USD; $1 credit = $1 usage)
 *
 * Kilo also exposes GET https://api.kilo.ai/api/profile, which returns the
 * account's organizations and `hasPersonalAccount`. Balances are per-environment
 * (personal vs each organization), so a team balance requires the optional
 * `x-kilocode-organizationid` header. This leaf reads the PERSONAL balance only
 * (no header) — matching the value shown on the individual billing page — which is
 * the account's default surface and keeps the monitor single-fetch and non-mutating.
 *
 * This leaf shapes that payload into the standard `{ plan, quotas }` usage response
 * (credits-style entry, DeepSeek / AgentRouter convention) for the Provider Limits
 * dashboard. It is deliberately NOT a routing signal: Kilo also serves free and
 * anonymous models, so a $0 balance must never disqualify the connection. It is
 * kept out of USAGE_FETCHER_PROVIDERS in services/usage.ts (quota preflight /
 * strict-zero-cost) and saturationSignals.ts short-circuits kilocode to 0 saturation.
 *
 * Security invariants:
 *  - the bearer token is only ever sent to the fixed KILOCODE_TRUSTED_HOST;
 *  - redirects are followed manually so the token cannot leak to a redirect target;
 *  - a missing/invalid balance surfaces as `{ message }`, never as a zero balance,
 *    and messages never include the token.
 */

import { sanitizeErrorMessage } from "../../utils/error.ts";
import { toRecord } from "./scalars.ts";
import { type UsageQuota } from "./quota.ts";
import { KILOCODE_QUOTA_SOURCE, KILOCODE_TRUSTED_HOST } from "@/shared/utils/kilocodeBalance";

type JsonRecord = Record<string, unknown>;

export const KILOCODE_MISSING_TOKEN_MESSAGE =
  "Kilo Code credit monitoring requires a connected OAuth account.";
export const KILOCODE_SESSION_EXPIRED_MESSAGE =
  "Kilo Code session expired or was rejected. Please reconnect the account.";

const KILOCODE_FETCH_TIMEOUT_MS = 10_000;

export type KilocodeBalance = {
  balance: number;
  isDepleted: boolean;
};

/** Fixed balance endpoint on the trusted host (no per-connection interpolation). */
export function buildKilocodeBalanceUrl(): string {
  return `https://${KILOCODE_TRUSTED_HOST}/api/profile/balance`;
}

/** Resolve the OAuth bearer token for a Kilo Code connection. */
export function resolveKilocodeToken(connection: JsonRecord): string {
  const direct = connection?.accessToken;
  if (typeof direct === "string" && direct.trim()) return direct.trim();
  const data = toRecord(connection?.providerSpecificData);
  const scoped = data.accessToken;
  return typeof scoped === "string" ? scoped.trim() : "";
}

/**
 * Validate the raw balance JSON. Returns the parsed balance, or an error string.
 * A missing/invalid `balance` is never coerced to 0.
 */
export function parseKilocodeBalance(
  raw: unknown
): { balance: KilocodeBalance } | { error: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { error: "Kilo Code balance response was not a JSON object." };
  }
  const payload = raw as JsonRecord;
  const balance = payload.balance;
  if (typeof balance !== "number" || !Number.isFinite(balance)) {
    return { error: "Kilo Code balance response is missing a valid balance value." };
  }
  const rawDepleted = payload.isDepleted;
  if (rawDepleted !== undefined && typeof rawDepleted !== "boolean") {
    return { error: "Kilo Code balance response returned an invalid isDepleted flag." };
  }
  return {
    balance: {
      balance: Math.max(0, balance),
      isDepleted: rawDepleted === true,
    },
  };
}

/** Shape a validated balance into the standard usage response. */
export function buildKilocodeUsageResult(balance: KilocodeBalance) {
  const remaining = Math.round(balance.balance * 100) / 100;
  const limitReached = balance.isDepleted || remaining <= 0;

  const quota: UsageQuota = {
    // Kilo exposes only a remaining balance (no purchased total), so `used` and
    // `total` stay 0 and the row renders as a credits balance, not a percentage.
    used: 0,
    total: 0,
    remaining,
    remainingPercentage: limitReached ? 0 : 100,
    resetAt: null,
    unlimited: false,
    currency: "USD",
    displayName: "Balance (USD)",
    quotaSource: KILOCODE_QUOTA_SOURCE,
  };

  return {
    plan: limitReached ? "Kilo Code (Depleted)" : "Kilo Code",
    quotas: { credits_usd: quota },
    isAvailable: !limitReached,
    limitReached,
    balanceUsd: remaining,
    remainingUsd: remaining,
  };
}

function isRedirectResponse(response: Response): boolean {
  return (
    response.type === "opaqueredirect" ||
    response.redirected ||
    (response.status >= 300 && response.status < 400)
  );
}

/** Release a discarded response body so the socket is not held until the timeout. */
function releaseResponseBody(response: Response): void {
  void response.body?.cancel().catch(() => {});
}

/**
 * Kilo Code credit balance for a connection. Always resolves; failures return
 * `{ message }`.
 */
export async function getKilocodeUsage(connection: JsonRecord) {
  const token = resolveKilocodeToken(connection);
  if (!token) return { message: KILOCODE_MISSING_TOKEN_MESSAGE };

  const url = buildKilocodeBalanceUrl();
  let response: Response;
  try {
    response = await fetch(url, {
      method: "GET",
      redirect: "manual",
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${token}`,
      },
      signal: AbortSignal.timeout(KILOCODE_FETCH_TIMEOUT_MS),
    });
  } catch (error) {
    const name = (error as { name?: unknown } | null)?.name;
    if (name === "TimeoutError" || name === "AbortError") {
      return { message: "Kilo Code balance request timed out." };
    }
    return {
      message: `Kilo Code balance request failed: ${sanitizeErrorMessage(
        (error as Error)?.message ?? error
      )}`,
    };
  }

  if (isRedirectResponse(response) || response.status === 401 || response.status === 403) {
    releaseResponseBody(response);
    return { message: KILOCODE_SESSION_EXPIRED_MESSAGE };
  }
  if (!response.ok) {
    releaseResponseBody(response);
    return { message: `Kilo Code balance returned HTTP ${response.status}.` };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(await response.text());
  } catch {
    return { message: "Kilo Code balance returned an unreadable (non-JSON) response." };
  }

  const result = parseKilocodeBalance(parsed);
  if ("error" in result) return { message: result.error };
  return buildKilocodeUsageResult(result.balance);
}
