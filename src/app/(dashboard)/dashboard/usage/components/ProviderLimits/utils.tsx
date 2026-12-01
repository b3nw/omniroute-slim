export { parseQuotaData, hasFixedQuotaOrder } from "./quotaParsing";
import { hasFixedQuotaOrder, hasCanonicalWindowOrder, sortQuotasByWindow } from "./quotaParsing";
import { getQuotaProviderKey } from "@/shared/utils/providerQuotaVisibility";
import {
  isGeminiAiStudioSnapshotStale,
  isGeminiAiStudioUsageConnection,
} from "@/shared/utils/geminiAiStudioQuota";
import {
  extractConnectionGeminiModelWindows,
  GEMINI_WINDOW_ORDER,
} from "@/shared/utils/geminiModelAggregation";
import { isInformationalQuotaWindow } from "@/shared/utils/informationalQuotaSources";
export { CURRENCY_SYMBOLS, formatQuotaAmountPair } from "./currencyFormat";

export const PROVIDER_PLAN_FALLBACKS: Readonly<Record<string, string | null>> = {
  "claude code": null,
  "kimi coding": null,
  kiro: null,
  "amazon q": null,
  "openai codex": null,
  codex: null,
  "github copilot": null,
  "google ai studio": "Free Tier",
};

const QUOTA_LABEL_MAP: Record<string, string> = {
  chat: "Chat",
  completions: "Completions",
  premium_interactions: "Premium",
  session: "Session",
  weekly: "Weekly",
  code_review: "Code Review",
  code_review_weekly: "Code Review Weekly",
  gpt_5_3_codex_spark_session: "GPT-5.3-Codex-Spark Session",
  gpt_5_3_codex_spark_weekly: "GPT-5.3-Codex-Spark Weekly",
  agentic_request: "Agentic",
  agentic_request_freetrial: "Agentic (Trial)",
  credits: "AI Credits",
  models: "Models",
  mcp_monthly: "Monthly",
  "search-prime": "Web Search",
  "web-reader": "Web Reader",
  zread: "Zread",
  "5 Hours Quota": "5 Hours",
  "Weekly Quota": "Weekly",
  "Monthly Tools": "Monthly Tools",
  tokens: "Tokens",
  time_limit: "Time Limit",
  banked_reset_credits: "Banked Reset Credits",
  gemini_5h: "Gemini 5 Hours",
  gemini_weekly: "Gemini Weekly",
  claude_gpt_5h: "Claude & GPT 5 Hours",
  claude_gpt_weekly: "Claude & GPT Weekly",
};

function toRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function isClaudeOrganizationTypeLabel(value: string) {
  return /^default_claude(?:_ai)?$/i.test(value.trim());
}

function normalizePlanCandidate(value: unknown) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  if (lower === "unknown") return null;
  if (Object.prototype.hasOwnProperty.call(PROVIDER_PLAN_FALLBACKS, lower)) {
    return PROVIDER_PLAN_FALLBACKS[lower] ?? null;
  }
  if (isClaudeOrganizationTypeLabel(trimmed)) return null;
  return trimmed;
}

function escapeRegExpToken(token: string): string {
  return token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Match tier tokens as whole words (avoids MINIMAX → Max, APPROVE → Pro, etc.). */
function hasTierToken(upper: string, token: string): boolean {
  const escaped = escapeRegExpToken(token.toUpperCase());
  const pattern = new RegExp(`(?:^|[^A-Z])${escaped}(?:[^A-Z]|$)`);
  return pattern.test(upper);
}

function toTitleCaseWords(value: string) {
  return value
    .split(/[\s_-]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

export function formatQuotaLabel(name: string) {
  const trimmed = typeof name === "string" ? name.trim() : "";
  if (!trimmed) return "";

  const mapped = QUOTA_LABEL_MAP[trimmed];
  if (mapped) return mapped;

  if (/^session\s*\(\d+[hm]\)$/i.test(trimmed)) {
    return "Session";
  }

  if (/^weekly\s*\(\d+d\)$/i.test(trimmed)) {
    return "Weekly";
  }

  const weeklyModelMatch = trimmed.match(/^weekly\s+(.+?)\s*\(\d+d\)$/i);
  if (weeklyModelMatch) {
    return `Weekly ${toTitleCaseWords(weeklyModelMatch[1])}`;
  }

  return toTitleCaseWords(trimmed.replace(/_/g, " "));
}

/**
 * Format ISO date string to countdown format (inspired by vscode-antigravity-cockpit)
 * @param {string|Date} date - ISO date string or Date object
 * @returns {string} Formatted countdown (e.g., "2d 5h 30m", "4h 40m", "15m") or "-"
 */
export function formatResetTime(date) {
  if (!date) return "-";

  try {
    const resetDate = typeof date === "string" ? new Date(date) : date;
    const now = new Date();
    const diffMs = (resetDate as any) - (now as any);

    if (diffMs <= 0) return "-";

    const totalMinutes = Math.ceil(diffMs / (1000 * 60));

    // < 60 minutes: show only minutes
    if (totalMinutes < 60) {
      return `${totalMinutes}m`;
    }

    const totalHours = Math.floor(totalMinutes / 60);
    const remainingMinutes = totalMinutes % 60;

    // < 24 hours: show hours and minutes
    if (totalHours < 24) {
      return `${totalHours}h ${remainingMinutes}m`;
    }

    // >= 24 hours: show days, hours, and minutes
    const days = Math.floor(totalHours / 24);
    const remainingHours = totalHours % 24;
    return `${days}d ${remainingHours}h ${remainingMinutes}m`;
  } catch (error) {
    return "-";
  }
}

/**
 * Get Tailwind color class based on percentage
 * @param {number} percentage - Remaining percentage (0-100)
 * @returns {string} Color name: "green" | "yellow" | "red"
 */
export function getStatusColor(percentage) {
  if (percentage > 70) return "green";
  if (percentage >= 30) return "yellow";
  return "red"; // 0-29% including 0% (out of quota) - show red
}

/**
 * Get status emoji based on percentage
 * @param {number} percentage - Remaining percentage (0-100)
 * @returns {string} Emoji: "🟢" | "🟡" | "🔴"
 */
export function getStatusEmoji(percentage) {
  if (percentage > 70) return "🟢";
  if (percentage >= 30) return "🟡";
  return "🔴"; // 0-29% including 0% (out of quota) - show red
}

/**
 * Calculate remaining percentage
 * @param {number} used - Used amount
 * @param {number} total - Total amount
 * @returns {number} Remaining percentage (0-100)
 */
export function calculatePercentage(used, total) {
  if (!total || total === 0) return 0;
  if (!used || used < 0) return 100;
  if (used >= total) return 0;

  return Math.round(((total - used) / total) * 100);
}

/**
 * Resolve the best available plan label using live usage first, then persisted
 * provider-specific connection metadata.
 */
export function resolvePlanValue(plan, providerSpecificData, providerId) {
  const livePlan = normalizePlanCandidate(plan);
  if (String(providerId || "").toLowerCase() === "grok-cli") return livePlan || null;

  const psd = toRecord(providerSpecificData);
  const persistedCandidates = [
    psd.workspacePlanType,
    psd.plan,
    psd.subscriptionTier,
    psd.subscription,
    psd.tier,
    psd.accountTier,
    // Claude OAuth bootstrap: rate_limit_tier has the Max 5x/20x multiplier.
    psd.organizationRateLimitTier,
    psd.rateLimitTier,
    psd.organizationType,
    // Codex OAuth bootstrap: chatgpt_plan_type is captured at import time
    // (src/lib/oauth/services/codexImport.ts) and is the only source of the
    // plan when the live Codex usage endpoint omits plan_type/planType (the
    // usage service then reports the literal string "unknown" — see
    // open-sse/services/usage/codex.ts).
    psd.chatgptPlanType,
  ];

  if (livePlan && normalizePlanTier(livePlan).key !== "free") {
    return livePlan;
  }

  for (const candidate of persistedCandidates) {
    const normalized = normalizePlanCandidate(candidate);
    if (normalized) return normalized;
  }

  return livePlan || null;
}

/**
 * Page-level Provider Limits plan map used by tier stats/filters.
 * Always passes provider so grok-cli never classifies from persisted PSD tiers.
 */
export function buildProviderLimitsResolvedPlans(
  connections: Array<{
    id: string;
    provider?: string | null;
    providerSpecificData?: unknown;
  }>,
  quotaData: Record<string, { plan?: unknown } | null | undefined>
): Record<string, string | null> {
  const out: Record<string, string | null> = {};
  for (const conn of connections) {
    out[conn.id] = resolvePlanValue(
      quotaData[conn.id]?.plan,
      conn.providerSpecificData,
      conn.provider
    );
  }
  return out;
}

function unknownPlanTier(raw: string | null = null) {
  return { key: "unknown", label: "Unknown", variant: "default", rank: 0, raw };
}

function formatUnknownPlanLabel(raw: string) {
  return raw
    .toLowerCase()
    .split(/[\s_-]+/)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

function matchClaudePlanTier(raw: string, upper: string) {
  const match = upper.match(/(?:DEFAULT_)?CLAUDE_(MAX|PRO|TEAM|ENTERPRISE|FREE)(?:_(\d+X))?/);
  if (!match) return null;

  const multiplier = match[2] ? ` ${match[2].toLowerCase()}` : "";
  const tiers = {
    MAX: { key: "ultra", label: `Max${multiplier}`, variant: "success", rank: 4, raw },
    PRO: { key: "pro", label: "Pro", variant: "success", rank: 3, raw },
    TEAM: { key: "team", label: "Team", variant: "info", rank: 6, raw },
    ENTERPRISE: { key: "enterprise", label: "Enterprise", variant: "info", rank: 7, raw },
    FREE: { key: "free", label: "Free", variant: "default", rank: 1, raw },
  };
  return tiers[match[1]];
}

function matchKeywordPlanTier(raw: string, upper: string) {
  if (upper.includes("PRO+") || upper.includes("PRO PLUS") || upper.includes("PROPLUS"))
    return { key: "plus", label: "Pro+", variant: "success", rank: 4, raw };
  if (upper.includes("ENTERPRISE") || upper.includes("CORP") || upper.includes("ORG"))
    return { key: "enterprise", label: "Enterprise", variant: "info", rank: 7, raw };
  if (upper.includes("TEAM") || upper.includes("CHATGPTTEAM"))
    return { key: "team", label: "Team", variant: "info", rank: 6, raw };
  if (upper.includes("BUSINESS") || upper.includes("STANDARD") || upper.includes("BIZ"))
    return { key: "business", label: "Business", variant: "warning", rank: 5, raw };
  if (upper.includes("STUDENT"))
    return { key: "pro", label: "Student", variant: "success", rank: 3, raw };
  if (upper.includes("ULTRA"))
    return { key: "ultra", label: "Ultra", variant: "success", rank: 4, raw };
  return null;
}

function matchTokenPlanTier(raw: string, upper: string) {
  if (hasTierToken(upper, "MAX"))
    return { key: "ultra", label: "Max", variant: "success", rank: 4, raw };
  if (hasTierToken(upper, "PRO") || hasTierToken(upper, "PREMIUM"))
    return { key: "pro", label: "Pro", variant: "success", rank: 3, raw };
  if (hasTierToken(upper, "STARTER"))
    return { key: "lite", label: "Starter", variant: "primary", rank: 2, raw };
  if (hasTierToken(upper, "LITE") || hasTierToken(upper, "LIGHT"))
    return { key: "lite", label: "Lite", variant: "primary", rank: 2, raw };
  if (hasTierToken(upper, "PLUS") || hasTierToken(upper, "PAID"))
    return { key: "plus", label: "Plus", variant: "success", rank: 2, raw };
  if (hasTierToken(upper, "PAYG"))
    return { key: "plus", label: "PAYG", variant: "success", rank: 2, raw };
  return null;
}

function matchFreePlanTier(raw: string, upper: string) {
  return upper.includes("FREE") ||
    upper.includes("BASIC") ||
    upper.includes("TRIAL") ||
    upper.includes("LEGACY")
    ? { key: "free", label: "Free", variant: "default", rank: 1, raw }
    : null;
}

/**
 * Normalize provider-specific plan labels into a shared tier taxonomy.
 * Supported tiers: enterprise, business, team, ultra, pro, plus, lite, free, unknown.
 */
export function normalizePlanTier(plan) {
  const raw = typeof plan === "string" ? plan.trim() : "";
  if (!raw) return unknownPlanTier(null);

  const upper = raw.toUpperCase();

  const lower = raw.toLowerCase();
  // Provider names that are not real plan tiers — map to configured fallback plan or unknown
  if (Object.prototype.hasOwnProperty.call(PROVIDER_PLAN_FALLBACKS, lower)) {
    const fallbackPlan = PROVIDER_PLAN_FALLBACKS[lower];
    if (!fallbackPlan) return unknownPlanTier(raw);
    return { ...normalizePlanTier(fallbackPlan), raw };
  }

  // Match Anthropic bootstrap strings (claude_max, default_claude_max_20x, etc.)
  // before the generic PRO/TEAM checks so underscored values don't fall through.
  const matched =
    matchClaudePlanTier(raw, upper) ||
    matchKeywordPlanTier(raw, upper) ||
    matchTokenPlanTier(raw, upper) ||
    matchFreePlanTier(raw, upper);
  return matched || { ...unknownPlanTier(raw), label: formatUnknownPlanLabel(raw) || "Unknown" };
}

// === Card Grid Helpers (T7) =================================================

// Card action-availability derivations. Extracted from QuotaCard so its
// `.some(...)` predicate branches don't count against the component's
// cyclomatic-complexity budget. Informational windows (Mistral budgets) never gate
// routing, so they are not cutoff-editable either.
export function getCutoffEditableQuotas(quotas: any[]): any[] {
  return quotas.filter(
    (q: any) => q && typeof q.name === "string" && !q.isCredits && !isInformationalQuotaWindow(q)
  );
}

export function computeCanEditCutoff(quotas: any[]): boolean {
  return getCutoffEditableQuotas(quotas).length > 0;
}

/**
 * Whether a visible connection's cached Provider Limits entry should be
 * auto-refreshed when opening the Provider Limits page.
 *
 * - Missing/empty quotas always refresh.
 * - Google AI Studio (`gemini`) rolling 60s / Pacific-day snapshots refresh whenever
 *   older than the 15s cache TTL, past any window `resetAt`, flagged
 *   `staleAfterReset`, or across a Pacific day boundary.
 * - Antigravity/agy entries refresh if any non-credit `gemini-*` row did not come
 *   from `retrieveUserQuota`.
 */
export function shouldAutoRefreshQuota(provider: string, cached: any, nowMs = Date.now()): boolean {
  const quotas = cached?.quotas;
  if (!Array.isArray(quotas) || quotas.length === 0) return true;
  if (isGeminiAiStudioUsageConnection({ provider })) {
    return isGeminiAiStudioSnapshotStale(cached, nowMs);
  }
  if (provider !== "antigravity" && provider !== "agy") return false;

  return quotas.some(
    (q: any) =>
      q &&
      typeof q.modelKey === "string" &&
      q.modelKey.startsWith("gemini-") &&
      !q.isCredits &&
      q.quotaSource !== "retrieveUserQuota"
  );
}

export function computeCanRedeemResetCredit(provider: string, quotas: any[]): boolean {
  return (
    provider === "codex" &&
    quotas.some((q: any) => q?.isResetCredits && Number(q.creditCount ?? q.remaining ?? 0) > 0)
  );
}

export function hasQuotaCutoffOverrides(connection: any): boolean {
  const overrides = (connection.quotaWindowThresholds as Record<string, number> | null) || null;
  return !!overrides && Object.keys(overrides).length > 0;
}

export const STATUS_EMOJI = {
  critical: "🔴",
  alert: "🟡",
  ok: "🟢",
  empty: "⚪",
} as const;

export type CardStatus = keyof typeof STATUS_EMOJI;

const QUOTA_BAR_GREEN_THRESHOLD = 50;
const QUOTA_BAR_YELLOW_THRESHOLD = 20;

function quotaRemainingPercent(q: any): number {
  return getQuotaRemainingPercentage(q);
}

function quotaStatus(q: any): "critical" | "alert" | "ok" {
  const pct = quotaRemainingPercent(q);
  if (pct <= QUOTA_BAR_YELLOW_THRESHOLD) return "critical";
  if (pct <= QUOTA_BAR_GREEN_THRESHOLD) return "alert";
  return "ok";
}

export function worstStatus(quotas: any[] | undefined): CardStatus {
  if (!quotas || quotas.length === 0) return "empty";
  let worst: "ok" | "alert" = "ok";
  for (const q of quotas) {
    const s = quotaStatus(q);
    if (s === "critical") return "critical";
    if (s === "alert" && worst === "ok") worst = "alert";
  }
  return worst;
}

const STATUS_ORDER: Record<"critical" | "alert" | "ok", number> = {
  critical: 0,
  alert: 1,
  ok: 2,
};

export function topQuotas(quotas: any[], n = 3, providerId?: string): any[] {
  const filtered = quotas.filter(Boolean);

  // Providers with a deterministic fixed-window order (Codex, GLM family,
  // Kimi Coding — see quotaParsing.ts) must keep the order
  // parseQuotaData() already established rather than being re-sorted by
  // status/remaining-%, which would undo it (#6687's collapsed-card sibling, #7764).
  if (hasFixedQuotaOrder(providerId)) {
    return filtered.slice(0, n);
  }

  // #7764 residual: any OTHER provider reporting rolling time windows (claude,
  // minimax, zai, command-code, ...) has an equally inherent session→weekly→
  // monthly order. Re-sorting those by remaining % makes two accounts of the
  // same provider render the bars in opposite positions. Detected from the
  // quota keys, so a new provider needs no list update.
  if (hasCanonicalWindowOrder(filtered)) {
    return sortQuotasByWindow(filtered).slice(0, n);
  }

  return [...filtered]
    .sort((a, b) => {
      const sa = STATUS_ORDER[quotaStatus(a)];
      const sb = STATUS_ORDER[quotaStatus(b)];
      if (sa !== sb) return sa - sb;
      return quotaRemainingPercent(a) - quotaRemainingPercent(b);
    })
    .slice(0, n);
}

/**
 * Clamp a remaining % to [0, 100]. Over-plan windows (Firecrawl inferred surplus
 * credits) deliberately report more than 100% and keep the upper value; a PAYG
 * overage (Mistral) reports 0% and is unaffected.
 */
export function clampRemainingPercent(value: number, overPlan?: boolean): number {
  const floored = Math.max(0, value);
  return overPlan === true ? floored : Math.min(100, floored);
}

export function getQuotaRemainingPercentage(q: any): number {
  if (q?.unlimited) return 100;
  const raw =
    q?.remainingPercentage !== undefined
      ? Number(q.remainingPercentage)
      : calculatePercentage(q?.used, q?.total);
  return clampRemainingPercent(raw, q?.overPlan);
}

export function isPercentageOnlyQuota(q: any): boolean {
  return q?.isPercentageOnly === true || q?.fractionReported === true;
}

export function shouldShowQuotaUsageCount(q: any): boolean {
  const total = Number(q?.total || 0);
  return total > 0 && q?.unlimited !== true && !isPercentageOnlyQuota(q);
}

export function getBarColor(remainingPercentage: number): {
  bar: string;
  text: string;
  bg: string;
} {
  if (remainingPercentage > QUOTA_BAR_GREEN_THRESHOLD) {
    return { bar: "#22c55e", text: "#22c55e", bg: "rgba(34,197,94,0.12)" };
  }
  if (remainingPercentage > QUOTA_BAR_YELLOW_THRESHOLD) {
    return { bar: "#eab308", text: "#eab308", bg: "rgba(234,179,8,0.12)" };
  }
  return { bar: "#ef4444", text: "#ef4444", bg: "rgba(239,68,68,0.12)" };
}

export function formatCountdown(resetAt: string | null | undefined): string | null {
  if (!resetAt) return null;
  try {
    const diff = new Date(resetAt).getTime() - Date.now();
    if (diff <= 0) return null;
    const h = Math.floor(diff / 3_600_000);
    const m = Math.floor((diff % 3_600_000) / 60_000);
    if (h >= 24) {
      const d = Math.floor(h / 24);
      return `${d}d ${h % 24}h ${m}m`;
    }
    return `${h}h ${m}m`;
  } catch {
    return null;
  }
}

export function getNextResetSummary(quotas: any[] | undefined): string | null {
  if (!quotas || quotas.length === 0) return null;
  const now = Date.now();
  let soonest = Number.POSITIVE_INFINITY;
  let soonestIso: string | null = null;
  for (const q of quotas) {
    if (!q?.resetAt) continue;
    const ts = new Date(q.resetAt).getTime();
    if (!Number.isFinite(ts) || ts <= now) continue;
    if (ts < soonest) {
      soonest = ts;
      soonestIso = typeof q.resetAt === "string" ? q.resetAt : new Date(ts).toISOString();
    }
  }
  return soonestIso ? formatCountdown(soonestIso) : null;
}

function addQuotaModelIdVariants(out: Set<string>, provider: string, modelId: string) {
  const raw = modelId.trim().toLowerCase();
  const providerId = provider.trim().toLowerCase();
  if (!raw) return;
  out.add(raw);
  if (!providerId) return;

  const prefix = `${providerId}/`;
  if (raw.startsWith(prefix)) {
    const stripped = raw.slice(prefix.length);
    if (stripped) out.add(stripped);
  } else {
    out.add(`${providerId}/${raw}`);
  }
}

export function collectHiddenQuotaModelIds(provider: string, payload: unknown): string[] {
  const hidden = new Set<string>();
  const data = toRecord(payload);
  const collect = (entries: unknown) => {
    if (!Array.isArray(entries)) return;
    for (const entry of entries) {
      const record = toRecord(entry);
      if (record.isHidden !== true) continue;
      if (typeof record.id === "string") addQuotaModelIdVariants(hidden, provider, record.id);
    }
  };

  collect(data.models);
  collect(data.modelCompatOverrides);
  return Array.from(hidden);
}

export function filterHiddenModelQuotas(
  provider: string,
  quotas: any[] | undefined,
  hiddenModelIds: string[] | undefined
): any[] {
  if (!Array.isArray(quotas)) return [];
  if (!hiddenModelIds || hiddenModelIds.length === 0) return quotas;

  const hidden = new Set(
    hiddenModelIds.map((id) => id.trim().toLowerCase()).filter((id) => id.length > 0)
  );
  if (hidden.size === 0) return quotas;

  return quotas.filter((quota) => {
    if (!quota || quota.isCredits) return true;
    const modelId =
      typeof quota.modelKey === "string" && quota.modelKey.trim()
        ? quota.modelKey
        : typeof quota.modelId === "string" && quota.modelId.trim()
          ? quota.modelId
          : typeof quota.model === "string" && quota.model.trim()
            ? quota.model
            : "";
    if (!modelId) return true;

    const candidates = new Set<string>();
    addQuotaModelIdVariants(candidates, provider, modelId);
    return !Array.from(candidates).some((candidate) => hidden.has(candidate));
  });
}

export function filterHiddenModelQuotasMap(
  provider: string,
  modelQuotas: unknown,
  hiddenModelIds: string[] | undefined
): unknown {
  if (!modelQuotas || typeof modelQuotas !== "object" || Array.isArray(modelQuotas)) {
    return modelQuotas;
  }
  if (!hiddenModelIds || hiddenModelIds.length === 0) return modelQuotas;

  const hidden = new Set(
    hiddenModelIds.map((id) => id.trim().toLowerCase()).filter((id) => id.length > 0)
  );
  if (hidden.size === 0) return modelQuotas;

  const filtered: Record<string, unknown> = {};
  for (const [modelId, windows] of Object.entries(modelQuotas as Record<string, unknown>)) {
    const candidates = new Set<string>();
    addQuotaModelIdVariants(candidates, provider, modelId);
    if (Array.from(candidates).some((candidate) => hidden.has(candidate))) continue;
    filtered[modelId] = windows;
  }
  return filtered;
}

// --- Per-user quota row visibility (upstream 9router#2371 port) ---------
// Distinct from collectHiddenQuotaModelIds()/filterHiddenModelQuotas() above:
// those hide rows for models the ADMIN hid in the model catalog. These hide rows
// the OPERATOR clicked "hide" on for their own view (persisted per-provider in
// settings.quotaVisibility), independent of model catalog state — e.g.
// temporarily decluttering a quota card without editing the catalog.

/** Stable identity for a quota row: prefer modelKey (survives displayName i18n), fall back to name. */
export function getQuotaVisibilityKey(quota: any): string {
  if (!quota || typeof quota !== "object") return "";
  return String(quota.modelKey || quota.name || "").trim();
}

function getProviderHiddenQuotaSet(
  provider: string,
  quotaVisibility: Record<string, { hidden?: string[] }> | undefined
): Set<string> {
  const hidden = quotaVisibility?.[provider]?.hidden;
  return new Set(Array.isArray(hidden) ? hidden.map(String) : []);
}

/** Returns quotas for `provider` with any operator-hidden rows removed. */
export function filterQuotasByVisibility(
  provider: string,
  quotas: any[] = [],
  quotaVisibility: Record<string, { hidden?: string[] }> = {}
): any[] {
  if (!Array.isArray(quotas) || quotas.length === 0) return [];
  const hidden = getProviderHiddenQuotaSet(provider, quotaVisibility);
  if (hidden.size === 0) return quotas;
  return quotas.filter((quota) => !hidden.has(getQuotaVisibilityKey(quota)));
}

/** Returns the subset of `quotas` for `provider` the operator hid (for the "Hidden: …" chip row). */
export function getHiddenQuotaRows(
  provider: string,
  quotas: any[] = [],
  quotaVisibility: Record<string, { hidden?: string[] }> = {}
): any[] {
  if (!Array.isArray(quotas) || quotas.length === 0) return [];
  const hidden = getProviderHiddenQuotaSet(provider, quotaVisibility);
  if (hidden.size === 0) return [];
  return quotas.filter((quota) => hidden.has(getQuotaVisibilityKey(quota)));
}

/**
 * Collect all visible quota windows for a connection across all in-scope models
 * (for Gemini `modelQuotas` when present, else `quotas`), honoring saved
 * operator `quotaVisibility`.
 */
export function getConnectionVisibleQuotaWindows(
  connection: { provider?: unknown } | null | undefined,
  quotaEntry: any,
  quotaVisibility?: Record<string, { hidden?: string[] }>
): any[] {
  if (!quotaEntry || typeof quotaEntry !== "object") return [];
  const provider = typeof connection?.provider === "string" ? connection.provider : "";
  const hasModelQuotas =
    (quotaEntry.modelQuotas &&
      typeof quotaEntry.modelQuotas === "object" &&
      !Array.isArray(quotaEntry.modelQuotas)) ||
    (quotaEntry.raw?.modelQuotas &&
      typeof quotaEntry.raw.modelQuotas === "object" &&
      !Array.isArray(quotaEntry.raw.modelQuotas));

  let windows: any[] = [];
  if (
    isGeminiAiStudioUsageConnection(connection) &&
    (hasModelQuotas || !Array.isArray(quotaEntry.quotas))
  ) {
    const perModel = extractConnectionGeminiModelWindows(quotaEntry);
    for (const modelWindows of perModel.values()) {
      for (const key of GEMINI_WINDOW_ORDER) {
        const win = modelWindows[key];
        if (win && win.total > 0) windows.push(win);
      }
    }
  } else if (Array.isArray(quotaEntry.quotas)) {
    windows = quotaEntry.quotas;
  }

  return filterQuotasByVisibility(provider, windows, quotaVisibility);
}

/**
 * Compute worst status across all visible quota windows for a connection
 * (including secondary Gemini models in `modelQuotas` and honoring `quotaVisibility`).
 */
export function getConnectionQuotaStatus(
  connection: { provider?: unknown } | null | undefined,
  quotaEntry: any,
  quotaVisibility?: Record<string, { hidden?: string[] }>
): CardStatus {
  const windows = getConnectionVisibleQuotaWindows(connection, quotaEntry, quotaVisibility);
  return worstStatus(windows);
}

/**
 * Compute the soonest future reset timestamp (ms) across all visible quota
 * windows for a connection (including secondary Gemini models).
 */
export function getConnectionSoonestResetMs(
  connection: { provider?: unknown } | null | undefined,
  quotaEntry: any,
  quotaVisibility?: Record<string, { hidden?: string[] }>,
  nowMs: number = Date.now()
): number {
  const windows = getConnectionVisibleQuotaWindows(connection, quotaEntry, quotaVisibility);
  if (windows.length === 0) return Number.POSITIVE_INFINITY;
  let soonest = Number.POSITIVE_INFINITY;
  for (const q of windows) {
    if (!q?.resetAt) continue;
    const ts = new Date(q.resetAt).getTime();
    if (Number.isFinite(ts) && ts > nowMs && ts < soonest) soonest = ts;
  }
  return soonest;
}

// --- Provider dropdown filter (PR #769 port) -----------------------------
// Pure helpers extracted from <ProviderLimits/> so the filter+dropdown logic
// can be exercised by unit tests without rendering React. Keep them free of
// browser-only globals so Node's native test runner can import them directly.

/**
 * Returns true when `connection` should be visible under the selected
 * `providerFilter`. The sentinel `"all"` matches every connection; any other
 * value must equal the connection's quota provider key (`getQuotaProviderKey`:
 * its `provider`, or `inferx` for an InferX compatible node) exactly.
 * Connections with a missing/non-string provider are filtered out when a
 * specific provider is selected (defensive — the live route only emits string
 * provider keys).
 */
export function matchesProviderFilter(
  connection: { provider?: unknown; providerSpecificData?: unknown } | null | undefined,
  providerFilter: string
): boolean {
  if (!providerFilter || providerFilter === "all") return true;
  if (!connection || typeof connection.provider !== "string") return false;
  return getQuotaProviderKey(connection) === providerFilter;
}

/**
 * Distinct quota provider keys present in `connections`, optionally sorted with
 * the supplied `compare` function (defaults to `String.prototype.localeCompare`
 * so tests get deterministic output without depending on the i18n-aware
 * `compareTr` helper). Empty / non-string provider values are skipped.
 */
export function buildProviderOptions(
  connections: ReadonlyArray<{ provider?: unknown; providerSpecificData?: unknown }>,
  compare: (a: string, b: string) => number = (a, b) => a.localeCompare(b)
): string[] {
  const seen = new Set<string>();
  for (const conn of connections) {
    const key = conn ? getQuotaProviderKey(conn) : "";
    if (key) seen.add(key);
  }
  return Array.from(seen).sort(compare);
}

// --- Deterministic quota-card ordering -------------------------------------
// Mirrors the dashboard/providers rule (`providerPageUtils.ts::
// sortProviderEntriesByName`): every level of ordering must end in a stable,
// data-independent tiebreak so cards never re-flow between refreshes.
//
// Before this, `visibleConnections` globally sorted ALL connections by
// status then soonest reset, and QuotaCardGrid grouped by first-appearance —
// so each provider group's position was decided by whichever of its accounts
// happened to sort first (status/reset change every refresh → groups
// shuffled). Provider rank is now a sort key again, so a group's position is
// fixed by PROVIDER_ORDER and account status/reset only orders accounts
// inside their own group.

export interface QuotaOrderConnection {
  id?: unknown;
  provider?: unknown;
  providerSpecificData?: unknown;
  name?: unknown;
  email?: unknown;
  displayName?: unknown;
}

/** Label/name key: providers-page `getProviderSortLabel` — case-insensitive display name. */
function quotaConnLabel(conn: QuotaOrderConnection): string {
  const name = typeof conn.name === "string" ? conn.name : "";
  const provider = typeof conn.provider === "string" ? conn.provider : "";
  return (name || provider).toLowerCase();
}

/** Technical tiebreak key: providers-page `providerId.localeCompare(...)` — ASCII on purpose. */
function quotaConnTiebreak(conn: QuotaOrderConnection): string {
  const email = typeof conn.email === "string" ? conn.email : "";
  const id = typeof conn.id === "string" ? conn.id : String(conn.id ?? "");
  return email || id;
}

function providerRank(provider: unknown, providerOrder: Record<string, number>): number {
  const key = typeof provider === "string" ? provider : "";
  return providerOrder[key] ?? 99;
}

/**
 * Order connections for the quota card grid. Levels (first non-zero wins):
 *   1. `PROVIDER_ORDER` rank — keeps each provider group glued to its fixed slot.
 *   2. Provider label (locale-aware, case-insensitive) — orders unranked providers.
 *   3. Provider key ASCII — deterministic tiebreak between aliased/equal labels.
 *   4. `accountCompare` (optional) — in-group intent (critical-first, soonest reset).
 *   5. Account label, then email/id ASCII — so equal-status accounts never shuffle.
 */
export function compareQuotaConnections<T extends QuotaOrderConnection>(
  a: T,
  b: T,
  opts: {
    providerOrder: Record<string, number>;
    providerLabels?: Record<string, string>;
    accountCompare?: (a: T, b: T) => number;
    compare?: (a: string, b: string) => number;
  }
): number {
  const cmp = opts.compare ?? ((x: string, y: string) => x.localeCompare(y));
  const labels = opts.providerLabels ?? {};

  // Quota provider key, so InferX compatible nodes sort inside the InferX group.
  const pa = getQuotaProviderKey(a);
  const pb = getQuotaProviderKey(b);
  const ra = providerRank(pa, opts.providerOrder);
  const rb = providerRank(pb, opts.providerOrder);
  if (ra !== rb) return ra - rb;

  const providerLabelCmp = cmp(labels[pa] ?? pa, labels[pb] ?? pb);
  if (providerLabelCmp !== 0) return providerLabelCmp;
  if (pa !== pb) return pa < pb ? -1 : 1;

  if (opts.accountCompare) {
    const acc = opts.accountCompare(a, b);
    if (acc !== 0) return acc;
  }

  const accountLabelCmp = cmp(quotaConnLabel(a), quotaConnLabel(b));
  if (accountLabelCmp !== 0) return accountLabelCmp;
  const ta = quotaConnTiebreak(a);
  const tb = quotaConnTiebreak(b);
  return ta < tb ? -1 : ta > tb ? 1 : 0;
}

/**
 * Order provider group keys for rendering. Same provider-level rule as
 * `compareQuotaConnections` (rank → label → key), used by QuotaCardGrid to
 * place group headers deterministically.
 */
export function compareProviderGroups(
  a: string,
  b: string,
  opts: {
    providerOrder: Record<string, number>;
    providerLabels?: Record<string, string>;
    compare?: (a: string, b: string) => number;
  }
): number {
  const cmp = opts.compare ?? ((x: string, y: string) => x.localeCompare(y));
  const labels = opts.providerLabels ?? {};
  const ra = providerRank(a, opts.providerOrder);
  const rb = providerRank(b, opts.providerOrder);
  if (ra !== rb) return ra - rb;
  const labelCmp = cmp(labels[a] ?? a, labels[b] ?? b);
  if (labelCmp !== 0) return labelCmp;
  return a < b ? -1 : a > b ? 1 : 0;
}
