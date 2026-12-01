/**
 * usage/mistral.ts — Mistral Vibe Code + API Studio monthly budget (informational only).
 *
 * GET api.mistral.ai/v1/billing/budget (needs see_org_inference_usage) returns nested
 * `vibe_budget` / `api_budget` details (top-level fields are undocumented api_budget
 * mirrors and are ignored); GET /v1/billing/subscription returns the plan. Shaped into
 * `{ plan, quotas: { vibe_monthly, api_monthly } }` for Provider Limits only: never in
 * services/usage.ts USAGE_FETCHER_PROVIDERS, windows carry MISTRAL_QUOTA_SOURCE, and the
 * key only goes to the fixed host for canonical connections (no redirects, 64 KiB cap,
 * SHA-256 cache key, scrubbed messages).
 */

import { createHash } from "node:crypto";
import { sanitizeErrorMessage } from "../../utils/error.ts";
import { getGlobalSingleton, registerMemoryPressureEvictor } from "../../utils/heapPressure.ts";
import { clampPercentage, roundCurrency, toRecord, toTitleCase } from "./scalars.ts";
import { type UsageQuota } from "./quota.ts";
import { MISTRAL_QUOTA_SOURCE } from "@/shared/utils/mistralQuota";

export { MISTRAL_QUOTA_SOURCE };

type JsonRecord = Record<string, unknown>;

export const MISTRAL_TRUSTED_HOST = "api.mistral.ai";
export const MISTRAL_BUDGET_URL = "https://api.mistral.ai/v1/billing/budget";
export const MISTRAL_SUBSCRIPTION_URL = "https://api.mistral.ai/v1/billing/subscription";

export const MISTRAL_NON_CANONICAL_MESSAGE =
  "Mistral billing quota is only available for canonical api.mistral.ai connections.";
export const MISTRAL_MISSING_KEY_MESSAGE = "No API key configured for Mistral connection.";
export const MISTRAL_INVALID_KEY_MESSAGE = "Mistral API key contains invalid characters.";

const MISTRAL_FETCH_TIMEOUT_MS = 10_000;
const MAX_RESPONSE_BYTES = 64 * 1024;
const CACHE_TTL_MS = 60_000;
const CACHE_MAX_ENTRIES = 128;
const CANONICAL_PATHS = new Set(["", "/v1", "/v1/chat/completions"]);
const CURRENCY_PATTERN = /^[A-Za-z]{3}$/;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;

export type MistralUsageResult = {
  plan?: string;
  quotas?: Record<string, UsageQuota>;
  message?: string;
};

class ResponseTooLargeError extends Error {}

type FetchOutcome =
  | { kind: "ok"; json: unknown }
  | { kind: "status"; status: number }
  | { kind: "redirect" }
  | { kind: "error"; detail: string };

// Anchored so sibling route chunks share one cache — and one evictor target (#51).
const usageCache = getGlobalSingleton(
  "omniroute.usage.mistralBillingBudget",
  () => new Map<string, { expiresAt: number; result: MistralUsageResult }>()
);
registerMemoryPressureEvictor("usage.mistralBillingBudget", () => usageCache.clear());

export function resetMistralUsageCacheForTests(): void {
  usageCache.clear();
}

/** The value itself when it is a non-null, non-array object; otherwise null. */
function asPlainRecord(value: unknown): JsonRecord | null {
  return toRecord(value) === value ? (value as JsonRecord) : null;
}

function isCanonicalMistralBaseUrl(value: unknown): boolean {
  if (value === undefined || value === null) return true;
  if (typeof value !== "string") return false;
  if (!value.trim()) return true;
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return false;
  }
  return (
    url.protocol === "https:" &&
    url.hostname.toLowerCase() === MISTRAL_TRUSTED_HOST &&
    (url.port === "" || url.port === "443") &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash &&
    CANONICAL_PATHS.has(url.pathname.replace(/\/+$/, ""))
  );
}

/** True when every configured base URL on the connection is canonical api.mistral.ai. */
export function isCanonicalMistralConnection(connection: JsonRecord | null | undefined): boolean {
  const data = asPlainRecord(connection?.providerSpecificData) ?? {};
  return isCanonicalMistralBaseUrl(data.baseUrl) && isCanonicalMistralBaseUrl(connection?.baseUrl);
}

/** Plan label from a validated `/subscription` payload (null when it was unavailable). */
export function formatMistralPlanLabel(sub: JsonRecord | null, anyPayg: boolean): string {
  const payg = anyPayg ? " (PAYG)" : "";
  if (!sub) return `Mistral${payg}`;
  const rawPlan = typeof sub.plan_name === "string" ? sub.plan_name.trim().toUpperCase() : "";
  if (sub.enterprise === true || rawPlan === "ENTERPRISE") return `Mistral Enterprise${payg}`;
  if (rawPlan === "INDIVIDUAL") return `Mistral Pro${payg}`;
  if (rawPlan === "EDU") return anyPayg ? "Mistral Student (EDU · PAYG)" : "Mistral Student (EDU)";
  if (rawPlan === "TEAM") return `Mistral Team${payg}`;
  if (rawPlan === "PAY_AS_YOU_GO" || (rawPlan === "FREE" && anyPayg)) return "Mistral PAYG";
  if (rawPlan === "FREE") return "Mistral Free";
  if (rawPlan) return `Mistral ${toTitleCase(rawPlan)}${payg}`;
  return `Mistral${payg}`;
}

/** One monthly pool window, or null when the pool reports no positive allowance. */
export function buildMistralQuotaWindow(
  detail: JsonRecord | null,
  baseLabel: string,
  poolPayg: boolean
): UsageQuota | null {
  if (!detail) return null;
  const initial = detail.initial_budget;
  const usage = detail.usage_percentage;
  if (typeof initial !== "number" || !Number.isFinite(initial) || initial <= 0) return null;
  if (typeof usage !== "number" || !Number.isFinite(usage)) return null;

  const pct = Math.max(0, usage);
  const remainingPercentage = clampPercentage(100 - pct);
  const resetAt =
    typeof detail.reset_at === "string" && Number.isFinite(Date.parse(detail.reset_at))
      ? new Date(detail.reset_at).toISOString()
      : null;
  const shared = {
    remainingPercentage,
    resetAt,
    unlimited: false,
    overPlan: pct > 100,
    displayName: poolPayg ? `${baseLabel} · PAYG` : baseLabel,
    quotaSource: MISTRAL_QUOTA_SOURCE,
  };
  const rawCurrency = typeof detail.currency === "string" ? detail.currency.trim() : "";

  if (CURRENCY_PATTERN.test(rawCurrency)) {
    // Built directly (not createQuotaFromUsage, which clamps used <= total) so a
    // PAYG overage keeps its real spend above the allowance.
    const total = roundCurrency(initial);
    const used = roundCurrency(initial * (pct / 100));
    const remaining = roundCurrency(Math.max(0, total - used));
    const currency = rawCurrency.toUpperCase();
    return { used, total, remaining, ...shared, fractionReported: false, currency };
  }

  // No usable currency: render the percentage only rather than inventing "USD".
  return {
    used: roundCurrency(Math.min(pct, 100)),
    total: 100,
    remaining: roundCurrency(Math.max(0, 100 - pct)),
    ...shared,
    fractionReported: true,
  };
}

const ZERO_ALLOWANCE_MESSAGES: Record<string, string> = {
  "Mistral Free":
    "Mistral Free plan has no included monthly budget; API access is governed by free-tier rate limits.",
  "Mistral PAYG":
    "Mistral Pay-As-You-Go active. Prepaid credit balance is not exposed by standard API key endpoints.",
};

function zeroAllowanceMessage(plan: string): string {
  if (ZERO_ALLOWANCE_MESSAGES[plan]) return ZERO_ALLOWANCE_MESSAGES[plan];
  if (plan.startsWith("Mistral Enterprise"))
    return "Mistral Enterprise plan has no monthly allowance reported on /v1/billing/budget.";
  return `${plan} connected. No active monthly allowance reported for this billing period.`;
}

/** Shape validated `/budget` + optional `/subscription` payloads into the usage response. */
export function buildMistralUsageResult(
  budget: JsonRecord,
  sub: JsonRecord | null
): MistralUsageResult {
  const vibe = asPlainRecord(budget.vibe_budget);
  const api = asPlainRecord(budget.api_budget);
  const vibePayg =
    typeof vibe?.payg_enabled === "boolean" ? vibe.payg_enabled : sub?.vibe_payg_enabled === true;
  const apiPayg =
    typeof sub?.payg_enabled === "boolean" ? sub.payg_enabled : api?.payg_enabled === true;
  const plan = formatMistralPlanLabel(sub, vibePayg || apiPayg);

  const quotas: Record<string, UsageQuota> = {};
  const vibeWindow = buildMistralQuotaWindow(vibe, "Vibe Code (Monthly)", vibePayg);
  if (vibeWindow) quotas.vibe_monthly = vibeWindow;
  const apiWindow = buildMistralQuotaWindow(api, "API Studio (Monthly)", apiPayg);
  if (apiWindow) quotas.api_monthly = apiWindow;

  if (Object.keys(quotas).length === 0) {
    return { plan, quotas: {}, message: zeroAllowanceMessage(plan) };
  }
  return { plan, quotas };
}

/** Read a response body as text, refusing anything larger than MAX_RESPONSE_BYTES. */
async function readBoundedText(response: Response): Promise<string> {
  const body = response.body;
  if (body && typeof body.getReader === "function") {
    const reader = body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_RESPONSE_BYTES) {
        void reader.cancel().catch(() => {});
        throw new ResponseTooLargeError();
      }
      chunks.push(value);
    }
    return Buffer.concat(chunks).toString("utf8");
  }
  const text = await response.text();
  if (Buffer.byteLength(text, "utf8") > MAX_RESPONSE_BYTES) throw new ResponseTooLargeError();
  return text;
}

function scrubSecret(text: string, secret: string): string {
  return secret ? text.split(secret).join("[redacted]") : text;
}

function describeError(error: unknown, apiKey: string): string {
  const name = (error as { name?: unknown } | null)?.name;
  if (name === "TimeoutError" || name === "AbortError") return "request timed out";
  if (error instanceof ResponseTooLargeError) return "response exceeded 64 KiB";
  const raw = (error as Error | null)?.message ?? error;
  return `request failed: ${scrubSecret(sanitizeErrorMessage(scrubSecret(String(raw), apiKey)), apiKey)}`;
}

async function fetchMistralJson(url: string, apiKey: string): Promise<FetchOutcome> {
  let response: Response;
  try {
    response = await fetch(url, {
      method: "GET",
      headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" },
      redirect: "manual",
      signal: AbortSignal.timeout(MISTRAL_FETCH_TIMEOUT_MS),
    });
  } catch (error) {
    return { kind: "error", detail: describeError(error, apiKey) };
  }
  const redirect =
    response.type === "opaqueredirect" ||
    response.redirected ||
    (response.status >= 300 && response.status < 400);
  if (redirect || response.status !== 200) {
    // Release the discarded body so the socket is not held until the timeout.
    void response.body?.cancel().catch(() => {});
    return redirect ? { kind: "redirect" } : { kind: "status", status: response.status };
  }
  try {
    return { kind: "ok", json: JSON.parse(await readBoundedText(response)) };
  } catch (error) {
    const detail =
      error instanceof SyntaxError ? "invalid JSON response" : describeError(error, apiKey);
    return { kind: "error", detail };
  }
}

const BUDGET_STATUS_MESSAGES: Record<number, string> = {
  401: "Mistral API key was rejected (HTTP 401). Check or rotate the key.",
  403: "Mistral API key lacks the see_org_inference_usage permission to view organization budgets.",
  402: "Mistral billing budget unavailable (HTTP 402 — payment required or budget exhausted).",
  404: "Mistral billing budget endpoint not available (HTTP 404).",
};

function budgetFailureMessage(outcome: FetchOutcome): string {
  if (outcome.kind === "redirect")
    return "Mistral billing endpoint returned an unexpected redirect.";
  if (outcome.kind === "status" && BUDGET_STATUS_MESSAGES[outcome.status]) {
    return BUDGET_STATUS_MESSAGES[outcome.status];
  }
  const detail =
    outcome.kind === "status"
      ? `HTTP ${outcome.status}`
      : outcome.kind === "error"
        ? outcome.detail
        : "budget payload was not a JSON object";
  return `Mistral billing API unavailable (${detail}).`;
}

function readCache(key: string): MistralUsageResult | null {
  const entry = usageCache.get(key);
  if (entry && entry.expiresAt > Date.now()) return structuredClone(entry.result);
  if (entry) usageCache.delete(key);
  return null;
}

function writeCache(key: string, result: MistralUsageResult): void {
  usageCache.delete(key);
  const oldest = usageCache.keys().next().value;
  if (usageCache.size >= CACHE_MAX_ENTRIES && oldest !== undefined) usageCache.delete(oldest);
  usageCache.set(key, { expiresAt: Date.now() + CACHE_TTL_MS, result: structuredClone(result) });
}

/**
 * Mistral monthly budget + plan for a `mistral` connection. Always resolves;
 * failures return `{ message }` (plus `plan` when `/subscription` still answered).
 * `forceRefresh` (manual Provider Limits refresh) skips the 60s cache read.
 */
export async function getMistralUsage(
  connection: JsonRecord,
  options?: { forceRefresh?: boolean }
): Promise<MistralUsageResult> {
  if (!isCanonicalMistralConnection(connection)) return { message: MISTRAL_NON_CANONICAL_MESSAGE };
  const apiKey = typeof connection?.apiKey === "string" ? connection.apiKey.trim() : "";
  if (!apiKey) return { message: MISTRAL_MISSING_KEY_MESSAGE };
  if (CONTROL_CHAR_PATTERN.test(apiKey)) return { message: MISTRAL_INVALID_KEY_MESSAGE };

  const cacheKey = createHash("sha256").update(apiKey).digest("hex");
  if (options?.forceRefresh !== true) {
    const cached = readCache(cacheKey);
    if (cached) return cached;
  }

  const settled = await Promise.allSettled([
    fetchMistralJson(MISTRAL_BUDGET_URL, apiKey),
    fetchMistralJson(MISTRAL_SUBSCRIPTION_URL, apiKey),
  ]);
  const [budgetOutcome, subOutcome] = settled.map((entry): FetchOutcome =>
    entry.status === "fulfilled"
      ? entry.value
      : { kind: "error", detail: describeError(entry.reason, apiKey) }
  );
  const sub = subOutcome.kind === "ok" ? asPlainRecord(subOutcome.json) : null;

  const budget = budgetOutcome.kind === "ok" ? asPlainRecord(budgetOutcome.json) : null;
  if (!budget) {
    // A rejected key (401) gets no plan; every other failure keeps the /subscription plan.
    // No `quotas` key: an empty object would replace the last good Provider Limits cache.
    const rejected = budgetOutcome.kind === "status" && budgetOutcome.status === 401;
    const plan =
      sub && !rejected
        ? formatMistralPlanLabel(sub, sub.payg_enabled === true || sub.vibe_payg_enabled === true)
        : null;
    return {
      ...(plan ? { plan } : {}),
      message: scrubSecret(budgetFailureMessage(budgetOutcome), apiKey),
    };
  }

  const result = buildMistralUsageResult(budget, sub);
  writeCache(cacheKey, result);
  return structuredClone(result);
}
