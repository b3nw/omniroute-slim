/**
 * usage/inferx.ts — InferX account credit balance (informational only).
 *
 * InferX exposes the tenant billing summary only to the web console session:
 *   GET https://model.inferx.net/proxy1/tenant/<tenant-id>/billing-summary
 *   Cookie: session=…   (a Bearer API key alone 302-redirects to /login)
 * The body is JSON even though Content-Type is often `text/plain`:
 *   { balance_cents, used_cents, total_credits_cents, currency, quota_exceeded }
 *
 * This leaf shapes that payload into the standard `{ plan, quotas }` usage
 * response (credits-style entry, DeepSeek/AgentRouter convention) for the
 * Provider Limits dashboard. It is deliberately NOT a routing signal: InferX is
 * kept out of USAGE_FETCHER_PROVIDERS in services/usage.ts (quota preflight /
 * strict-zero-cost) and providerLimits.ts skips the routing quota cache for it.
 *
 * Security invariants:
 *  - the session cookie is only ever sent to the fixed INFERX_TRUSTED_HOST,
 *    never to the connection's base URL or a redirect target (`redirect: "manual"`);
 *  - tenant IDs are restricted to `[A-Za-z0-9_-]` so they cannot alter the path;
 *  - cookies containing control characters (CR/LF header injection) are rejected;
 *  - errors, redirects and malformed payloads surface as `{ message }`, never as a
 *    zero balance, and messages never include the cookie.
 */

import { sanitizeErrorMessage } from "../../utils/error.ts";
import { toRecord } from "./scalars.ts";
import { type UsageQuota } from "./quota.ts";
import { INFERX_QUOTA_SOURCE, INFERX_TRUSTED_HOST } from "@/shared/utils/inferxConnection";

type JsonRecord = Record<string, unknown>;
type EnvLike = Record<string, string | undefined>;

export const INFERX_SESSION_EXPIRED_MESSAGE =
  "InferX session expired or redirected to login. Please refresh the session cookie.";
export const INFERX_MISSING_TENANT_MESSAGE =
  "InferX credit monitoring requires a configured tenant ID.";
export const INFERX_MISSING_COOKIE_MESSAGE = "InferX credit monitoring requires a session cookie.";

const INFERX_DEFAULT_COOKIE_NAME = "session";
const INFERX_FETCH_TIMEOUT_MS = 10_000;
const TENANT_ID_PATTERN = /^[A-Za-z0-9_-]{1,256}$/;
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;
const CURRENCY_PATTERN = /^[A-Za-z]{3}$/;

export type InferxBillingSummary = {
  balanceCents: number;
  usedCents: number;
  totalCreditsCents: number;
  currency: string;
  quotaExceeded: boolean;
};

type InferxUsageOptions = {
  /** Environment used for the tenant/cookie fallbacks (defaults to process.env). */
  env?: EnvLike;
};

function firstNonEmptyString(...values: unknown[]): string {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

/** Per-connection tenant ID, falling back to OMNIROUTE_INFERX_TENANT_ID / INFERX_TENANT_ID. */
export function resolveInferxTenantId(providerSpecificData: unknown, env: EnvLike = process.env) {
  const data = toRecord(providerSpecificData);
  return firstNonEmptyString(
    data.inferxTenantId,
    env.OMNIROUTE_INFERX_TENANT_ID,
    env.INFERX_TENANT_ID
  );
}

/** Per-connection session cookie, falling back to OMNIROUTE_INFERX_SESSION_COOKIE / INFERX_SESSION_COOKIE. */
export function resolveInferxSessionCookie(
  providerSpecificData: unknown,
  env: EnvLike = process.env
) {
  const data = toRecord(providerSpecificData);
  return firstNonEmptyString(
    data.inferxSessionCookie,
    data.inferxCookie,
    env.OMNIROUTE_INFERX_SESSION_COOKIE,
    env.INFERX_SESSION_COOKIE
  );
}

export function isValidInferxTenantId(tenantId: string): boolean {
  return TENANT_ID_PATTERN.test(tenantId);
}

/** Billing-summary URL on the fixed trusted host; null when the tenant ID is unsafe. */
export function buildInferxBillingSummaryUrl(tenantId: string): string | null {
  if (!isValidInferxTenantId(tenantId)) return null;
  return `https://${INFERX_TRUSTED_HOST}/proxy1/tenant/${encodeURIComponent(tenantId)}/billing-summary`;
}

/**
 * Normalize a pasted session cookie into a Cookie header value. Accepts
 * `session=xyz`, a full `a=b; session=xyz` header (optionally prefixed with
 * `Cookie:`), or a bare token (sent as `session=<token>`). Returns null when the
 * value is empty or contains control characters (header injection guard).
 */
export function normalizeInferxCookieHeader(rawValue: string): string | null {
  if (typeof rawValue !== "string" || CONTROL_CHAR_PATTERN.test(rawValue)) return null;
  const value = rawValue
    .trim()
    .replace(/^cookie\s*:\s*/i, "")
    .trim();
  if (!value) return null;
  return value.includes("=") ? value : `${INFERX_DEFAULT_COOKIE_NAME}=${value}`;
}

function readCents(payload: JsonRecord, field: string): number | null {
  const value = payload[field];
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

/**
 * Validate the raw billing-summary JSON. Returns the parsed summary, or an
 * error string naming the offending field — a missing/invalid number is never
 * coerced to 0.
 */
export function parseInferxBillingSummary(
  raw: unknown
): { summary: InferxBillingSummary } | { error: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { error: "InferX billing summary was not a JSON object." };
  }
  const payload = raw as JsonRecord;

  const balanceCents = readCents(payload, "balance_cents");
  const usedCents = readCents(payload, "used_cents");
  const totalCreditsCents = readCents(payload, "total_credits_cents");
  for (const [field, value] of [
    ["balance_cents", balanceCents],
    ["used_cents", usedCents],
    ["total_credits_cents", totalCreditsCents],
  ] as const) {
    if (value === null) {
      return { error: `InferX billing summary is missing a valid ${field} value.` };
    }
  }

  const rawCurrency = payload.currency;
  let currency = "USD";
  if (rawCurrency !== undefined && rawCurrency !== null && rawCurrency !== "") {
    if (typeof rawCurrency !== "string" || !CURRENCY_PATTERN.test(rawCurrency.trim())) {
      return { error: "InferX billing summary returned an invalid currency." };
    }
    currency = rawCurrency.trim().toUpperCase();
  }

  const rawQuotaExceeded = payload.quota_exceeded;
  if (rawQuotaExceeded !== undefined && typeof rawQuotaExceeded !== "boolean") {
    return { error: "InferX billing summary returned an invalid quota_exceeded flag." };
  }

  return {
    summary: {
      balanceCents: balanceCents as number,
      usedCents: usedCents as number,
      totalCreditsCents: totalCreditsCents as number,
      currency,
      quotaExceeded: rawQuotaExceeded === true,
    },
  };
}

function centsToDollars(cents: number): number {
  return Math.round(cents) / 100;
}

/** Shape a validated summary into the standard usage response. */
export function buildInferxUsageResult(summary: InferxBillingSummary) {
  const balance = centsToDollars(summary.balanceCents);
  const used = centsToDollars(summary.usedCents);
  const total = centsToDollars(summary.totalCreditsCents);
  const { currency, quotaExceeded } = summary;
  const limitReached = quotaExceeded || balance <= 0;

  let remainingPercentage: number;
  if (limitReached) remainingPercentage = 0;
  else if (total > 0) {
    remainingPercentage = Math.round(Math.min(100, (balance / total) * 100) * 10) / 10;
  } else remainingPercentage = 100;

  const quota: UsageQuota = {
    used,
    total,
    remaining: balance,
    remainingPercentage,
    resetAt: null,
    unlimited: false,
    currency,
    displayName: `Balance (${currency})`,
    quotaSource: INFERX_QUOTA_SOURCE,
  };

  return {
    plan: quotaExceeded ? "InferX (Quota Exceeded)" : "InferX",
    quotas: { [`credits_${currency.toLowerCase()}`]: quota },
    isAvailable: !limitReached,
    limitReached,
    ...(currency === "USD" ? { balanceUsd: balance, remainingUsd: balance } : {}),
  };
}

function isRedirectResponse(response: Response): boolean {
  return (
    response.type === "opaqueredirect" ||
    response.redirected ||
    (response.status >= 300 && response.status < 400)
  );
}

/**
 * InferX credit balance for a connection (first-class `inferx` provider or a
 * compatible node pointed at InferX). Always resolves; failures return `{ message }`.
 */
export async function getInferxUsage(connection: JsonRecord, options: InferxUsageOptions = {}) {
  const env = options.env ?? process.env;
  const providerSpecificData = connection?.providerSpecificData;

  const tenantId = resolveInferxTenantId(providerSpecificData, env);
  if (!tenantId) return { message: INFERX_MISSING_TENANT_MESSAGE };
  const url = buildInferxBillingSummaryUrl(tenantId);
  if (!url) {
    return {
      message:
        "InferX tenant ID is invalid. Use only letters, numbers, hyphens and underscores.",
    };
  }

  const rawCookie = resolveInferxSessionCookie(providerSpecificData, env);
  if (!rawCookie) return { message: INFERX_MISSING_COOKIE_MESSAGE };
  const cookieHeader = normalizeInferxCookieHeader(rawCookie);
  if (!cookieHeader) {
    return { message: "InferX session cookie contains invalid characters. Paste it again." };
  }

  let response: Response;
  try {
    response = await fetch(url, {
      method: "GET",
      redirect: "manual",
      headers: {
        Accept: "application/json, text/plain;q=0.9",
        Cookie: cookieHeader,
      },
      signal: AbortSignal.timeout(INFERX_FETCH_TIMEOUT_MS),
    });
  } catch (error) {
    const name = (error as { name?: unknown } | null)?.name;
    if (name === "TimeoutError" || name === "AbortError") {
      return { message: "InferX billing summary request timed out." };
    }
    return {
      message: `InferX billing summary request failed: ${sanitizeErrorMessage(
        (error as Error)?.message ?? error
      )}`,
    };
  }

  if (isRedirectResponse(response) || response.status === 401 || response.status === 403) {
    return { message: INFERX_SESSION_EXPIRED_MESSAGE };
  }
  if (!response.ok) {
    return { message: `InferX billing summary returned HTTP ${response.status}.` };
  }

  let parsed: unknown;
  try {
    // Parse the body regardless of Content-Type — InferX serves JSON as text/plain.
    parsed = JSON.parse(await response.text());
  } catch {
    return { message: "InferX billing summary returned an unreadable (non-JSON) response." };
  }

  const result = parseInferxBillingSummary(parsed);
  if ("error" in result) return { message: result.error };
  return buildInferxUsageResult(result.summary);
}
