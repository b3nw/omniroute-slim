/**
 * Gemini AI Studio reactive 429 self-heal (Phase D) + Pacific midnight window math.
 *
 * Pure open-sse leaf module (zero imports from src/) that:
 *  1. Computes Pacific Time (America/Los_Angeles) day boundaries and ms-until-midnight
 *     for Google AI Studio daily RPD/TPD resets (DST-safe).
 *  2. Parses Google RPC 429 payloads (`google.rpc.RetryInfo`, `google.rpc.QuotaFailure`,
 *     array-wrapped streaming error envelopes, and plain-text metric lines).
 *  3. Maintains a bounded, TTL-cached per-(connectionId, model, bucket) synced-limit
 *     table that self-heals mismatched limits observed in Google 429 responses without
 *     ever mutating open-sse/config/geminiRateLimits.json.
 *  4. Resolves per-connection 429 fallback cooldowns for accountFallback.checkFallbackError.
 */

import { RateLimitReason } from "../config/constants.ts";
import type { GeminiEffectiveLimitOptions } from "./geminiRateLimitTracker.ts";
import {
  parseDetailedRetryHintFromJsonBody,
  parseDelayString,
  MAX_SHORT_RETRY_HINT_MS,
} from "./retryAfterJson.ts";

export type GeminiQuotaBucket = "rpm" | "tpm" | "rpd" | "tpd";

export type GeminiPreDispatchErrorCode =
  "GEMINI_RPM_EXHAUSTED" | "GEMINI_TPM_EXHAUSTED" | "GEMINI_RPD_EXHAUSTED" | "GEMINI_TPD_EXHAUSTED";

const GEMINI_PRE_DISPATCH_CODES = new Set<string>([
  "GEMINI_RPM_EXHAUSTED",
  "GEMINI_TPM_EXHAUSTED",
  "GEMINI_RPD_EXHAUSTED",
  "GEMINI_TPD_EXHAUSTED",
]);

export function isGeminiPreDispatchRateLimitCode(
  code: string | null | undefined
): code is GeminiPreDispatchErrorCode {
  return typeof code === "string" && GEMINI_PRE_DISPATCH_CODES.has(code);
}

// ── Trusted local provenance for Gemini pre-dispatch 429 responses ───────────
// Mirrors rateLimitManager/errors.ts: the WeakMap identity (not public error
// codes or headers) proves the 429 was emitted by OmniRoute's local Gemini
// pre-dispatch gate rather than upstream, preventing combo lockouts without
// poisoning sibling accounts for the same model.

export interface TrustedGeminiPreDispatchRejection {
  code: GeminiPreDispatchErrorCode;
  bucket: GeminiQuotaBucket;
  retryAfterMs?: number;
}

const trustedGeminiPreDispatchResponses = new WeakMap<
  Response,
  TrustedGeminiPreDispatchRejection
>();

export function markTrustedGeminiPreDispatchResponse(
  response: Response,
  rejection: TrustedGeminiPreDispatchRejection
): Response {
  trustedGeminiPreDispatchResponses.set(response, Object.freeze({ ...rejection }));
  return response;
}

export function getTrustedGeminiPreDispatchResponse(
  response: Response | null | undefined
): TrustedGeminiPreDispatchRejection | null {
  if (!response) return null;
  return trustedGeminiPreDispatchResponses.get(response) ?? null;
}

export function inheritTrustedGeminiPreDispatchResponse(
  source: Response,
  target: Response
): Response {
  const rejection = trustedGeminiPreDispatchResponses.get(source);
  if (rejection) trustedGeminiPreDispatchResponses.set(target, rejection);
  return target;
}

// ── Pacific Time (America/Los_Angeles) daily reset helpers ───────────────────

const PACIFIC_TZ = "America/Los_Angeles";
const MAX_DAILY_RESET_MS = 25 * 60 * 60 * 1000;

const ptPartsFormatter = new Intl.DateTimeFormat("en-US", {
  timeZone: PACIFIC_TZ,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

interface DateParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

function getPacificParts(epochMs: number): DateParts {
  const parts = ptPartsFormatter.formatToParts(new Date(epochMs));
  let year = 0;
  let month = 1;
  let day = 1;
  let hour = 0;
  let minute = 0;
  let second = 0;
  for (const part of parts) {
    const val = Number.parseInt(part.value, 10);
    if (part.type === "year") year = val;
    else if (part.type === "month") month = val;
    else if (part.type === "day") day = val;
    else if (part.type === "hour") hour = val === 24 ? 0 : val;
    else if (part.type === "minute") minute = val;
    else if (part.type === "second") second = val;
  }
  return { year, month, day, hour, minute, second };
}

/**
 * Convert a Pacific Time midnight (year, month, day 00:00:00 America/Los_Angeles)
 * into its exact UTC epoch millisecond timestamp (DST-aware).
 */
function pacificMidnightToUtcMs(year: number, month: number, day: number): number {
  const targetLocalAsUtc = Date.UTC(year, month - 1, day, 0, 0, 0, 0);
  // Start with PST guess (UTC-8 -> 08:00Z). Two iterations converge cleanly across DST.
  let guess = targetLocalAsUtc + 8 * 60 * 60 * 1000;
  for (let i = 0; i < 2; i++) {
    const p = getPacificParts(guess);
    const observedLocalAsUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second, 0);
    const diff = observedLocalAsUtc - targetLocalAsUtc;
    if (diff === 0) break;
    guess -= diff;
  }
  return guess;
}

export function getPacificDateKey(nowMs: number = Date.now()): string {
  const p = getPacificParts(nowMs);
  const mm = String(p.month).padStart(2, "0");
  const dd = String(p.day).padStart(2, "0");
  return `${p.year}-${mm}-${dd}`;
}

export function getPacificDayStartMs(nowMs: number = Date.now()): number {
  const p = getPacificParts(nowMs);
  return pacificMidnightToUtcMs(p.year, p.month, p.day);
}

export function getNextPacificMidnightMs(nowMs: number = Date.now()): number {
  const p = getPacificParts(nowMs);
  const nextCal = new Date(Date.UTC(p.year, p.month - 1, p.day + 1));
  return pacificMidnightToUtcMs(
    nextCal.getUTCFullYear(),
    nextCal.getUTCMonth() + 1,
    nextCal.getUTCDate()
  );
}

export function getMsUntilNextPacificMidnight(nowMs: number = Date.now()): number {
  const nextMs = getNextPacificMidnightMs(nowMs);
  const diff = nextMs - nowMs;
  if (!Number.isFinite(diff) || diff <= 0) return 1_000;
  return Math.min(Math.max(diff, 1_000), MAX_DAILY_RESET_MS);
}

// ── Bounded + cached synced limits from observed Google 429s ─────────────────

export const MAX_SYNCED_LIMIT_ENTRIES = 256;
export const SYNCED_LIMIT_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours

export const SYNCED_LIMIT_BOUNDS: Readonly<
  Record<GeminiQuotaBucket, { readonly min: number; readonly max: number }>
> = {
  rpm: { min: 1, max: 100_000 },
  rpd: { min: 1, max: 10_000_000 },
  tpm: { min: 100, max: 100_000_000 },
  tpd: { min: 100, max: 1_000_000_000 },
};

interface SyncedLimitEntry {
  value: number;
  expiresAt: number;
  observedAt: number;
  quotaId?: string;
}

// Key: `${connKey}\0${modelKey}\0${bucket}`
const syncedLimitCache = new Map<string, SyncedLimitEntry>();

function normalizeConnKey(connectionId?: string | null): string {
  return typeof connectionId === "string" && connectionId.trim().length > 0
    ? connectionId.trim()
    : "default";
}

function normalizeModelKey(modelId: string | null | undefined): string {
  if (!modelId || typeof modelId !== "string") return "";
  return modelId
    .trim()
    .replace(/^gemini\//, "")
    .trim()
    .replace(/^models\//, "")
    .trim();
}

function makeSyncedKey(connKey: string, modelKey: string, bucket: GeminiQuotaBucket): string {
  return `${connKey}\0${modelKey}\0${bucket}`;
}

export function isValidSyncedLimit(bucket: GeminiQuotaBucket, value: unknown): value is number {
  if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value)) {
    return false;
  }
  const bounds = SYNCED_LIMIT_BOUNDS[bucket];
  return value >= bounds.min && value <= bounds.max;
}

function setSyncedLimit(
  connectionId: string | null | undefined,
  modelId: string | null | undefined,
  bucket: GeminiQuotaBucket,
  rawValue: number,
  nowMs: number,
  quotaId?: string
): boolean {
  const modelKey = normalizeModelKey(modelId);
  if (!modelKey) return false;
  const intValue = Number.isFinite(rawValue) ? Math.trunc(rawValue) : Number.NaN;
  if (intValue !== rawValue || !isValidSyncedLimit(bucket, intValue)) return false;

  const connKey = normalizeConnKey(connectionId);
  const key = makeSyncedKey(connKey, modelKey, bucket);

  // Refresh LRU insertion order
  syncedLimitCache.delete(key);
  while (syncedLimitCache.size >= MAX_SYNCED_LIMIT_ENTRIES) {
    const oldestKey = syncedLimitCache.keys().next().value;
    if (typeof oldestKey !== "string") break;
    syncedLimitCache.delete(oldestKey);
  }

  syncedLimitCache.set(key, {
    value: intValue,
    observedAt: nowMs,
    expiresAt: nowMs + SYNCED_LIMIT_TTL_MS,
    quotaId,
  });
  return true;
}

export function getSyncedModelLimits(
  modelId: string,
  connectionId?: string | null,
  nowMs: number = Date.now()
): Partial<Record<GeminiQuotaBucket, number>> {
  const modelKey = normalizeModelKey(modelId);
  if (!modelKey) return {};
  const connKey = normalizeConnKey(connectionId);
  const out: Partial<Record<GeminiQuotaBucket, number>> = {};

  for (const bucket of ["rpm", "rpd", "tpm", "tpd"] as const) {
    const key = makeSyncedKey(connKey, modelKey, bucket);
    const entry = syncedLimitCache.get(key);
    if (!entry) continue;
    if (entry.expiresAt <= nowMs) {
      syncedLimitCache.delete(key);
      continue;
    }
    out[bucket] = entry.value;
  }

  return out;
}

export function getSyncedLimitCacheSize(): number {
  return syncedLimitCache.size;
}

export function resetSyncedLimits(): void {
  syncedLimitCache.clear();
}

// ── Google RPC 429 JSON & text parsing ───────────────────────────────────────

export interface GeminiQuotaViolation {
  quotaId?: string;
  quotaMetric?: string;
  quotaDimensions?: Record<string, string>;
  model?: string;
  bucket: GeminiQuotaBucket | null;
  limitValue: number | null;
}

export interface ParsedGemini429Details {
  retryDelayMs: number | null;
  retryDelayProvenance: "google_rpc_retry_info" | "body" | null;
  violations: GeminiQuotaViolation[];
  isDailyQuota: boolean;
  primaryBucket: GeminiQuotaBucket | null;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function parsePositiveInteger(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isInteger(value) && value > 0 ? value : null;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!/^\d+$/.test(trimmed)) return null;
    const n = Number(trimmed);
    return Number.isSafeInteger(n) && n > 0 ? n : null;
  }
  return null;
}

export function classifyBucketFromQuotaIdentifiers(
  quotaId?: string | null,
  quotaMetric?: string | null
): GeminiQuotaBucket | null {
  const idLower = (quotaId || "").toLowerCase();
  const metricLower = (quotaMetric || "").toLowerCase();

  // Check quotaId first because Google uses the same quotaMetric
  // ("generate_content_free_tier_requests") for both RPM and RPD while
  // distinguishing them in quotaId ("...PerDay..." vs "...PerMinute...").
  if (idLower) {
    const isDay =
      idLower.includes("perday") || idLower.includes("per_day") || idLower.includes("daily");
    const isMinute =
      idLower.includes("perminute") || idLower.includes("per_minute") || idLower.includes("minute");
    const isToken = idLower.includes("token");
    const isRequest = idLower.includes("request");

    if (isToken && isDay) return "tpd";
    if (isToken && isMinute) return "tpm";
    if (isRequest && isDay) return "rpd";
    if (isRequest && isMinute) return "rpm";
    if (isDay && !isToken) return "rpd";
    if (isToken) return "tpm";
    if (isMinute) return "rpm";
  }

  if (metricLower) {
    const isDay = metricLower.includes("_per_day") || metricLower.includes("per day");
    const isToken =
      metricLower.includes("input_token_count") ||
      metricLower.includes("token_count") ||
      metricLower.includes("tokens");
    if (isToken && isDay) return "tpd";
    if (isDay) return "rpd";
    if (isToken) return "tpm";
    if (metricLower.includes("_requests") || metricLower.includes("requests")) return "rpm";
  }

  return null;
}

function extractStringDimensions(raw: unknown): Record<string, string> | undefined {
  const rec = asRecord(raw);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(rec)) {
    if (typeof v === "string" && v.trim()) {
      out[k] = v.trim();
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function extractRetryInfoMsFromDetails(details: unknown): number | null {
  if (!Array.isArray(details)) return null;
  for (const item of details) {
    const rec = asRecord(item);
    const type = String(rec["@type"] ?? "");
    if (!type.includes("RetryInfo")) continue;
    const ms = parseDelayString(rec.retryDelay);
    if (ms !== null && ms > 0) return Math.min(ms, MAX_SHORT_RETRY_HINT_MS);
  }
  return null;
}

function parseViolationsFromText(text: string): GeminiQuotaViolation[] {
  const out: GeminiQuotaViolation[] = [];
  if (!text) return out;
  const regex =
    /quota exceeded for metric:\s*(generativelanguage\.googleapis\.com\/[^\s,]+)(?:,\s*limit:\s*(\d+))?(?:,\s*model:\s*([^\s,\n]+))?/gi;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    const quotaMetric = match[1];
    const limitValue = match[2] ? parsePositiveInteger(match[2]) : null;
    const model = match[3] ? match[3].trim() : undefined;
    const bucket = classifyBucketFromQuotaIdentifiers(undefined, quotaMetric);
    out.push({ quotaMetric, model, bucket, limitValue });
  }
  return out;
}

function pickPrimaryBucket(violations: GeminiQuotaViolation[]): GeminiQuotaBucket | null {
  const priority: readonly GeminiQuotaBucket[] = ["rpd", "tpd", "tpm", "rpm"];
  for (const p of priority) {
    if (violations.some((v) => v.bucket === p)) return p;
  }
  return null;
}

export function parseGemini429Details(payload: unknown): ParsedGemini429Details {
  let rawText = "";
  let parsedObj: unknown = null;

  if (typeof payload === "string") {
    rawText = payload;
    try {
      parsedObj = JSON.parse(payload);
    } catch {
      parsedObj = null;
    }
  } else if (payload && typeof payload === "object") {
    parsedObj = payload;
    try {
      rawText = JSON.stringify(payload);
    } catch {
      rawText = "";
    }
  }

  let retryDelayMs: number | null = null;
  let retryDelayProvenance: "google_rpc_retry_info" | "body" | null = null;

  if (rawText) {
    const detailed = parseDetailedRetryHintFromJsonBody(rawText, MAX_SHORT_RETRY_HINT_MS);
    if (detailed) {
      retryDelayMs = detailed.retryAfterMs;
      retryDelayProvenance = detailed.provenance;
    }
  }

  const root = asRecord(
    Array.isArray(parsedObj) && parsedObj.length > 0 ? parsedObj[0] : parsedObj
  );
  const errorObj = asRecord(root.error);
  const details = errorObj.details ?? root.details;
  const messageText =
    typeof errorObj.message === "string"
      ? errorObj.message
      : typeof root.message === "string"
        ? root.message
        : rawText;

  if (retryDelayMs === null) {
    const detailRetry = extractRetryInfoMsFromDetails(details);
    if (detailRetry !== null) {
      retryDelayMs = detailRetry;
      retryDelayProvenance = "google_rpc_retry_info";
    }
  }

  const violations: GeminiQuotaViolation[] = [];
  if (Array.isArray(details)) {
    for (const detail of details) {
      const rec = asRecord(detail);
      const type = String(rec["@type"] ?? "");
      if (!type.includes("QuotaFailure")) continue;
      const list = Array.isArray(rec.violations) ? rec.violations : [];
      for (const rawViolation of list) {
        const v = asRecord(rawViolation);
        const quotaId = typeof v.quotaId === "string" ? v.quotaId.trim() : undefined;
        const quotaMetric = typeof v.quotaMetric === "string" ? v.quotaMetric.trim() : undefined;
        const quotaDimensions = extractStringDimensions(v.quotaDimensions);
        const model = quotaDimensions?.model;
        let limitValue =
          parsePositiveInteger(v.quotaValue) ??
          parsePositiveInteger(v.quotaLimitValue) ??
          parsePositiveInteger(v.limit);
        if (limitValue === null && typeof v.description === "string") {
          const descMatch = /limit:\s*(\d+)/i.exec(v.description);
          if (descMatch) limitValue = parsePositiveInteger(descMatch[1]);
        }
        const bucket = classifyBucketFromQuotaIdentifiers(quotaId, quotaMetric);
        violations.push({
          quotaId,
          quotaMetric,
          quotaDimensions,
          model,
          bucket,
          limitValue,
        });
      }
    }
  }

  // Fallback / enrichment from text lines when structured QuotaFailure was absent or stripped
  if (violations.length === 0 && messageText) {
    violations.push(...parseViolationsFromText(messageText));
  }

  const primaryBucket = pickPrimaryBucket(violations);
  const isDailyQuota = primaryBucket === "rpd" || primaryBucket === "tpd";

  return {
    retryDelayMs,
    retryDelayProvenance,
    violations,
    isDailyQuota,
    primaryBucket,
  };
}

export interface ObservedGemini429Result {
  parsed: ParsedGemini429Details;
  syncedUpdates: Array<{ model: string; bucket: GeminiQuotaBucket; limit: number }>;
  cooldownMs: number | null;
  dailyQuotaExhausted: boolean;
  retryHintSource: "google_rpc_retry_info" | "body" | undefined;
}

/**
 * Observe a Gemini 429 response body:
 *  - Self-heals bounded, cached limits from any structured QuotaFailure or metric limit.
 *  - Computes authoritative cooldown (RetryInfo.retryDelay or next Pacific midnight for daily quota).
 */
export function observeGemini429Response(
  modelId: string | null | undefined,
  payload: unknown,
  connectionId?: string | null,
  nowMs: number = Date.now()
): ObservedGemini429Result {
  const parsed = parseGemini429Details(payload);
  const syncedUpdates: Array<{ model: string; bucket: GeminiQuotaBucket; limit: number }> = [];

  for (const violation of parsed.violations) {
    if (!violation.bucket || violation.limitValue === null) continue;
    const targetModel = normalizeModelKey(violation.model || modelId);
    if (!targetModel) continue;
    if (
      setSyncedLimit(
        connectionId,
        targetModel,
        violation.bucket,
        violation.limitValue,
        nowMs,
        violation.quotaId
      )
    ) {
      syncedUpdates.push({
        model: targetModel,
        bucket: violation.bucket,
        limit: violation.limitValue,
      });
    }
  }

  let cooldownMs: number | null = null;
  let retryHintSource: "google_rpc_retry_info" | "body" | undefined;
  let dailyQuotaExhausted = false;

  // Daily QuotaFailure (RPD/TPD) must NEVER be downgraded to a short minute
  // cooldown even when Google also attaches a short RetryInfo delay.
  if (parsed.isDailyQuota) {
    const msUntilPtMidnight = getMsUntilNextPacificMidnight(nowMs);
    cooldownMs =
      parsed.retryDelayMs !== null && parsed.retryDelayMs >= 60 * 60 * 1000
        ? parsed.retryDelayMs
        : msUntilPtMidnight;
    retryHintSource = "google_rpc_retry_info";
    dailyQuotaExhausted = true;
  } else if (parsed.retryDelayMs !== null && parsed.retryDelayMs > 0) {
    cooldownMs = parsed.retryDelayMs;
    retryHintSource = parsed.retryDelayProvenance ?? "google_rpc_retry_info";
  }

  return {
    parsed,
    syncedUpdates,
    cooldownMs,
    dailyQuotaExhausted,
    retryHintSource,
  };
}

export interface Gemini429FallbackDecision {
  shouldFallback: boolean;
  cooldownMs: number;
  baseCooldownMs?: number;
  newBackoffLevel?: number;
  usedUpstreamRetryHint?: boolean;
  retryHintSource?: "header" | "google_rpc_retry_info" | "body";
  reason: string;
  dailyQuotaExhausted?: boolean;
  quotaResetHintMs?: number;
}

export interface GeminiLocalLimitCheckResult {
  allowed: boolean;
  exhaustedBucket?: GeminiQuotaBucket;
}

function buildLocalDailyQuotaFallback(nowMs?: number): Gemini429FallbackDecision {
  const msUntilPtMidnight = getMsUntilNextPacificMidnight(nowMs);
  return {
    shouldFallback: true,
    cooldownMs: msUntilPtMidnight,
    baseCooldownMs: msUntilPtMidnight,
    quotaResetHintMs: msUntilPtMidnight,
    newBackoffLevel: 0,
    usedUpstreamRetryHint: false,
    reason: RateLimitReason.QUOTA_EXHAUSTED,
    dailyQuotaExhausted: true,
  };
}

/**
 * Pure decision helper invoked by accountFallback.checkFallbackError for Gemini 429s.
 * Keeps accountFallback.ts minimal while handling RetryInfo, daily PT reset,
 * synced-total self-healing, and per-connection local counter checks.
 */
export function resolveGemini429Fallback(params: {
  errorStr: string;
  upstreamDetails?: unknown;
  model: string | null;
  connectionId?: string | null;
  limitOptions?: GeminiEffectiveLimitOptions | null;
  buildRetryableFallback: (
    reason: (typeof RateLimitReason)[keyof typeof RateLimitReason]
  ) => Gemini429FallbackDecision;
  checkLocalLimit?: (
    modelId: string,
    options?: GeminiEffectiveLimitOptions
  ) => GeminiLocalLimitCheckResult;
  isRpdExhausted?: (modelId: string, connectionId?: string | null) => boolean;
  isTpdExhausted?: (modelId: string, connectionId?: string | null) => boolean;
  isRpmExhausted?: (modelId: string, connectionId?: string | null) => boolean;
  isTpmExhausted?: (modelId: string, connectionId?: string | null) => boolean;
}): Gemini429FallbackDecision | null {
  const { errorStr, upstreamDetails, model, connectionId, buildRetryableFallback } = params;
  // Prefer full structured upstreamDetails (which preserves google.rpc.QuotaFailure
  // quotaId / RetryInfo details stripped from error.message) and fall back to errorStr.
  let observed =
    upstreamDetails !== undefined && upstreamDetails !== null
      ? observeGemini429Response(model, upstreamDetails, connectionId)
      : observeGemini429Response(model, errorStr, connectionId);
  if (
    upstreamDetails !== undefined &&
    upstreamDetails !== null &&
    observed.parsed.violations.length === 0 &&
    observed.parsed.retryDelayMs === null &&
    errorStr
  ) {
    observed = observeGemini429Response(model, errorStr, connectionId);
  }
  const { parsed } = observed;

  // 1. Daily QuotaFailure / daily metric -> ALWAYS preserve daily QUOTA_EXHAUSTED
  // and PT-midnight cooldown (cannot be downgraded by an accompanying short RetryInfo).
  if (parsed.isDailyQuota) {
    const msUntilPtMidnight = getMsUntilNextPacificMidnight();
    const dailyCooldownMs =
      parsed.retryDelayMs !== null && parsed.retryDelayMs >= 60 * 60 * 1000
        ? parsed.retryDelayMs
        : msUntilPtMidnight;
    return {
      shouldFallback: true,
      cooldownMs: dailyCooldownMs,
      baseCooldownMs: dailyCooldownMs,
      quotaResetHintMs: dailyCooldownMs,
      newBackoffLevel: 0,
      usedUpstreamRetryHint: true,
      retryHintSource: "google_rpc_retry_info",
      reason: RateLimitReason.QUOTA_EXHAUSTED,
      dailyQuotaExhausted: true,
    };
  }

  // 2. Authoritative RetryInfo.retryDelay present on non-daily Google 429 JSON
  if (
    parsed.retryDelayMs !== null &&
    parsed.retryDelayMs > 0 &&
    parsed.retryDelayProvenance === "google_rpc_retry_info"
  ) {
    return {
      shouldFallback: true,
      cooldownMs: parsed.retryDelayMs,
      baseCooldownMs: parsed.retryDelayMs,
      quotaResetHintMs: parsed.retryDelayMs,
      newBackoffLevel: 0,
      usedUpstreamRetryHint: true,
      retryHintSource: "google_rpc_retry_info",
      reason: RateLimitReason.RATE_LIMIT_EXCEEDED,
    };
  }

  // 3. Explicit per-minute RPM/TPM metric from Google error body
  if (parsed.primaryBucket === "rpm" || parsed.primaryBucket === "tpm") {
    return buildRetryableFallback(RateLimitReason.RATE_LIMIT_EXCEEDED);
  }

  // 4. Local per-(connectionId, model) counters when the error body names no metric
  if (model) {
    if (params.checkLocalLimit) {
      const { includeStaticFreeTierLimits: _ignored, ...safeLimitOptions } =
        params.limitOptions ?? {};
      void _ignored;
      const localCheck = params.checkLocalLimit(model, {
        ...safeLimitOptions,
        connectionId: safeLimitOptions.connectionId ?? connectionId,
      });
      if (!localCheck.allowed) {
        if (localCheck.exhaustedBucket === "rpd" || localCheck.exhaustedBucket === "tpd") {
          return buildLocalDailyQuotaFallback(safeLimitOptions.nowMs);
        }
        if (localCheck.exhaustedBucket === "rpm" || localCheck.exhaustedBucket === "tpm") {
          return buildRetryableFallback(RateLimitReason.RATE_LIMIT_EXCEEDED);
        }
      }
    } else {
      if (
        params.isRpdExhausted?.(model, connectionId) ||
        params.isTpdExhausted?.(model, connectionId)
      ) {
        return buildLocalDailyQuotaFallback();
      }
      if (
        params.isRpmExhausted?.(model, connectionId) ||
        params.isTpmExhausted?.(model, connectionId)
      ) {
        return buildRetryableFallback(RateLimitReason.RATE_LIMIT_EXCEEDED);
      }
    }
  }

  // 5. Gemini 429 boilerplate ("You exceeded your current quota, please check your
  //    plan and billing details") is emitted for EVERY rate limit type (RPM/TPM/RPD).
  //    When no daily metric and no local daily exhaustion applies, classify as a
  //    retryable RATE_LIMIT_EXCEEDED instead of falling through to generic
  //    OpenAI-style CREDITS_EXHAUSTED_SIGNALS ("exceeded your current quota").
  if (/exceeded your current quota/i.test(errorStr)) {
    return buildRetryableFallback(RateLimitReason.RATE_LIMIT_EXCEEDED);
  }

  return null;
}
