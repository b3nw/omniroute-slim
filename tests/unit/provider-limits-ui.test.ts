import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";

const providerLimitUtils =
  await import("../../src/app/(dashboard)/dashboard/usage/components/ProviderLimits/utils.tsx");
const geminiAggregation = await import("../../src/shared/utils/geminiModelAggregation.ts");
const { GEMINI_AI_STUDIO_QUOTA_SOURCE, getPacificDateKey } =
  await import("../../src/shared/utils/geminiAiStudioQuota.ts");
const providerConstants = await import("../../src/shared/constants/providers.ts");
const settingsSchemas = await import("../../src/shared/validation/settingsSchemas.ts");

type ParsedQuota = {
  name?: string;
  isResetCredits?: boolean;
  isCredits?: boolean;
  creditCount?: number;
};

test("provider plan fallbacks normalize to Unknown instead of repeating provider labels", () => {
  const tier = providerLimitUtils.normalizePlanTier("Claude Code");

  assert.equal(tier.key, "unknown");
  assert.equal(tier.label, "Unknown");
});

test("Gemini AI Studio Free Tier and cached Google AI Studio plans normalize to Free tier without Unknown bucket", () => {
  assert.equal(providerLimitUtils.PROVIDER_PLAN_FALLBACKS["google ai studio"], "Free Tier");

  const freeTier = providerLimitUtils.normalizePlanTier("Free Tier");
  assert.equal(freeTier.key, "free");
  assert.equal(freeTier.label, "Free");

  const cachedTier = providerLimitUtils.normalizePlanTier("Google AI Studio");
  assert.equal(cachedTier.key, "free");
  assert.equal(cachedTier.label, "Free");
  assert.notEqual(cachedTier.label, "Google Ai Studio");

  const resolved = providerLimitUtils.buildProviderLimitsResolvedPlans(
    [
      { id: "gem-cached", provider: "gemini" },
      { id: "gem-fresh", provider: "gemini" },
    ],
    {
      "gem-cached": { plan: "Google AI Studio" },
      "gem-fresh": { plan: "Free Tier" },
    }
  );
  assert.equal(resolved["gem-cached"], "Free Tier");
  assert.equal(resolved["gem-fresh"], "Free Tier");
  assert.equal(providerLimitUtils.normalizePlanTier(resolved["gem-cached"]).key, "free");
  assert.equal(providerLimitUtils.normalizePlanTier(resolved["gem-fresh"]).key, "free");
});

test("client-safe getPacificDateKey honors PST (UTC-8) vs PDT (UTC-7) midnight boundaries", () => {
  // PST (Nov 2, 2026, UTC-8): 07:59:59.999Z is Nov 1; 08:00:00.000Z is Nov 2
  assert.equal(getPacificDateKey(Date.parse("2026-11-02T07:59:59.999Z")), "2026-11-01");
  assert.equal(getPacificDateKey(Date.parse("2026-11-02T08:00:00.000Z")), "2026-11-02");
  // PDT (June 15, 2026, UTC-7): 06:59:59.999Z is June 14; 07:00:00.000Z is June 15
  assert.equal(getPacificDateKey(Date.parse("2026-06-15T06:59:59.999Z")), "2026-06-14");
  assert.equal(getPacificDateKey(Date.parse("2026-06-15T07:00:00.000Z")), "2026-06-15");
  // Spring-forward (March 9, 2026, UTC-7): 06:59:59.999Z is March 8; 07:00:00.000Z is March 9
  assert.equal(getPacificDateKey(Date.parse("2026-03-09T06:59:59.999Z")), "2026-03-08");
  assert.equal(getPacificDateKey(Date.parse("2026-03-09T07:00:00.000Z")), "2026-03-09");
});

test("tier token matching avoids substring false positives", () => {
  assert.equal(providerLimitUtils.normalizePlanTier("MiniMax").key, "unknown");
  assert.equal(providerLimitUtils.normalizePlanTier("APPROVE").key, "unknown");
  assert.equal(providerLimitUtils.normalizePlanTier("Max").key, "ultra");
  assert.equal(providerLimitUtils.normalizePlanTier("Pro").key, "pro");
});

test("paid individual tiers use non-gray badge variants", () => {
  assert.equal(providerLimitUtils.normalizePlanTier("Plus").variant, "success");
  assert.equal(providerLimitUtils.normalizePlanTier("Pro").variant, "success");
  assert.equal(providerLimitUtils.normalizePlanTier("Student").variant, "success");
  assert.equal(providerLimitUtils.normalizePlanTier("Lite").key, "lite");
  assert.equal(providerLimitUtils.normalizePlanTier("Lite").label, "Lite");
  assert.notEqual(providerLimitUtils.normalizePlanTier("Lite").variant, "default");
  assert.equal(providerLimitUtils.normalizePlanTier("Free").variant, "default");
});

test("Codex workspacePlanType is used when live plan is missing or unknown", () => {
  const resolvedPlan = providerLimitUtils.resolvePlanValue("unknown", {
    workspacePlanType: "plus",
  });

  assert.equal(resolvedPlan, "plus");
  const tier = providerLimitUtils.normalizePlanTier(resolvedPlan);
  assert.equal(tier.key, "plus");
  assert.equal(tier.variant, "success");
});

test("Claude providerSpecificData plan is used when live plan is missing", () => {
  const resolvedPlan = providerLimitUtils.resolvePlanValue(null, {
    plan: "Pro",
  });

  assert.equal(resolvedPlan, "Pro");
  const tier = providerLimitUtils.normalizePlanTier(resolvedPlan);
  assert.equal(tier.key, "pro");
  assert.equal(tier.variant, "success");
});

test("Claude bootstrap rate_limit_tier maps default_claude_max_20x to Max 20x", () => {
  const resolvedPlan = providerLimitUtils.resolvePlanValue(null, {
    organizationType: "default_claude_ai",
    organizationRateLimitTier: "default_claude_max_20x",
  });

  assert.equal(resolvedPlan, "default_claude_max_20x");
  const tier = providerLimitUtils.normalizePlanTier(resolvedPlan);
  assert.equal(tier.key, "ultra");
  assert.equal(tier.label, "Max 20x");
});

test("Claude organization_type default_claude_ai is ignored without rate_limit_tier", () => {
  const resolvedPlan = providerLimitUtils.resolvePlanValue("Claude Code", {
    organizationType: "default_claude_ai",
  });

  assert.equal(resolvedPlan, null);
  const tier = providerLimitUtils.normalizePlanTier(resolvedPlan);
  assert.equal(tier.label, "Unknown");
});

test("MiniMax coding plan titles map to tier badges", () => {
  const proTier = providerLimitUtils.normalizePlanTier("MiniMax Coding Plan Pro");
  assert.equal(proTier.key, "pro");
  assert.equal(proTier.label, "Pro");

  const starterTier = providerLimitUtils.normalizePlanTier("Starter");
  assert.equal(starterTier.key, "lite");
  assert.equal(starterTier.label, "Starter");

  const minimaxOnly = providerLimitUtils.normalizePlanTier("MiniMax Coding Plan");
  assert.notEqual(minimaxOnly.key, "ultra");
});

test("tier token matching ignores embedded substrings", () => {
  assert.equal(providerLimitUtils.normalizePlanTier("APPROVE").key, "unknown");
  assert.equal(providerLimitUtils.normalizePlanTier("LITERAL").key, "unknown");
});

test("remaining percentage helpers reflect remaining quota and stale resets refill to 100", () => {
  assert.equal(providerLimitUtils.calculatePercentage(0, 100), 100);
  assert.equal(providerLimitUtils.calculatePercentage(17, 100), 83);
  assert.equal(providerLimitUtils.calculatePercentage(60, 100), 40);

  const past = new Date(Date.now() - 60_000).toISOString();
  const parsed = providerLimitUtils.parseQuotaData("codex", {
    quotas: {
      session: { used: 83, total: 100, resetAt: past },
    },
  });

  assert.equal(parsed.length, 1);
  assert.equal(providerLimitUtils.calculatePercentage(parsed[0].used, parsed[0].total), 100);
});

test("Codex quota rows use stable OpenAI Codex order with banked reset credits last", () => {
  const parsed = providerLimitUtils.parseQuotaData("codex", {
    bankedResetCredits: 2,
    quotas: {
      gpt_5_3_codex_spark_weekly: { used: 100, total: 100, remainingPercentage: 0 },
      weekly: { used: 2, total: 100, remainingPercentage: 98 },
      gpt_5_3_codex_spark_session: { used: 0, total: 100, remainingPercentage: 100 },
      session: { used: 10, total: 100, remainingPercentage: 90 },
    },
  });

  assert.deepEqual(
    parsed.map((quota) => quota.name),
    [
      "session",
      "weekly",
      "gpt_5_3_codex_spark_session",
      "gpt_5_3_codex_spark_weekly",
      "banked_reset_credits",
    ]
  );
  assert.equal(providerLimitUtils.formatQuotaLabel(parsed[2].name), "GPT-5.3-Codex-Spark Session");
  assert.equal(providerLimitUtils.formatQuotaLabel(parsed[4].name), "Banked Reset Credits");
});

test("percentage-only quotas hide redundant usage counts while counted quotas keep them", () => {
  const codex = providerLimitUtils.parseQuotaData("codex", {
    quotas: {
      session: { used: 7, total: 100, remainingPercentage: 93 },
      weekly: { used: 28, total: 100, remainingPercentage: 72 },
    },
  });

  assert.equal(codex.length, 2);
  assert.equal(codex[0].isPercentageOnly, true);
  assert.equal(providerLimitUtils.shouldShowQuotaUsageCount(codex[0]), false);
  assert.equal(providerLimitUtils.shouldShowQuotaUsageCount(codex[1]), false);

  const counted = providerLimitUtils.parseQuotaData("kimi-coding", {
    quotas: {
      Weekly: {
        used: 28,
        total: 100,
        remaining: 72,
        remainingPercentage: 72,
      },
    },
  });

  assert.equal(counted.length, 1);
  assert.equal(counted[0].isPercentageOnly, undefined);
  assert.equal(providerLimitUtils.shouldShowQuotaUsageCount(counted[0]), true);
});

test("Firecrawl over-plan quota displays remaining credits against the plan baseline", () => {
  const parsed = providerLimitUtils.parseQuotaData("firecrawl", {
    quotas: {
      monthly: {
        used: 0,
        total: 1000,
        remaining: 1450,
        remainingPercentage: 145,
        extraCreditsInferred: 450,
        overPlan: true,
      },
    },
  });

  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].used, 0);
  assert.equal(parsed[0].total, 1000);
  assert.equal(parsed[0].remaining, 1450);
  assert.equal(providerLimitUtils.getQuotaRemainingPercentage(parsed[0]), 145);
  assert.equal(parsed[0].extraCreditsInferred, 450);
  assert.equal(parsed[0].overPlan, true);
  assert.equal(providerLimitUtils.shouldShowQuotaUsageCount(parsed[0]), true);
});

test("Codex banked reset credits parse as an integer reset-credit counter", () => {
  const parsed = providerLimitUtils.parseQuotaData("codex", {
    quotas: {
      session: { used: 7, total: 100, remainingPercentage: 93 },
    },
    bankedResetCredits: 2,
  });

  const resetCredits = (parsed as ParsedQuota[]).find(
    (quota) => quota.name === "banked_reset_credits"
  );
  assert.ok(resetCredits);
  assert.equal(resetCredits.isResetCredits, true);
  assert.equal(resetCredits.isCredits, undefined);
  assert.equal(resetCredits.creditCount, 2);
});

test("quota labels normalize session and weekly windows while preserving readable titles", () => {
  assert.equal(providerLimitUtils.formatQuotaLabel("session"), "Session");
  assert.equal(providerLimitUtils.formatQuotaLabel("session (5h)"), "Session");
  assert.equal(providerLimitUtils.formatQuotaLabel("weekly"), "Weekly");
  assert.equal(providerLimitUtils.formatQuotaLabel("weekly (7d)"), "Weekly");
  assert.equal(providerLimitUtils.formatQuotaLabel("weekly sonnet (7d)"), "Weekly Sonnet");
  assert.equal(providerLimitUtils.formatQuotaLabel("code_review"), "Code Review");
  assert.equal(providerLimitUtils.formatQuotaLabel("code_review_weekly"), "Code Review Weekly");
  assert.equal(providerLimitUtils.formatQuotaLabel("mcp_monthly"), "Monthly");
});

test("MiniMax providers are exposed to the limits dashboard support list", () => {
  assert.ok(providerConstants.USAGE_SUPPORTED_PROVIDERS.includes("zai"));
  assert.ok(providerConstants.USAGE_SUPPORTED_PROVIDERS.includes("minimax"));
  assert.ok(providerConstants.USAGE_SUPPORTED_PROVIDERS.includes("minimax-cn"));
});

test("MiniMax quota payloads use generic provider parsing and stale resets still refill", () => {
  const future = new Date(Date.now() + 5 * 60_000).toISOString();
  const past = new Date(Date.now() - 5 * 60_000).toISOString();

  const parsed = providerLimitUtils.parseQuotaData("minimax", {
    quotas: {
      "session (5h)": {
        used: 400,
        total: 1500,
        remaining: 1100,
        remainingPercentage: 73.3,
        resetAt: future,
      },
      "weekly (7d)": {
        used: 1200,
        total: 15000,
        remaining: 13800,
        remainingPercentage: 92,
        resetAt: past,
      },
    },
  });

  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].name, "session (5h)");
  assert.equal(parsed[0].used, 400);
  assert.equal(parsed[0].total, 1500);
  assert.equal(parsed[1].name, "weekly (7d)");
  assert.equal(parsed[1].used, 0);
  assert.equal(parsed[1].remainingPercentage, 100);
  assert.equal(providerLimitUtils.formatQuotaLabel(parsed[0].name), "Session");
  assert.equal(providerLimitUtils.formatQuotaLabel(parsed[1].name), "Weekly");
});

test("GLM quota rows are ordered by session, weekly, then monthly", () => {
  const parsed = providerLimitUtils.parseQuotaData("glm", {
    quotas: {
      mcp_monthly: { used: 10, total: 100, remainingPercentage: 90 },
      weekly: { used: 20, total: 100, remainingPercentage: 80 },
      session: { used: 30, total: 100, remainingPercentage: 70 },
    },
  });

  assert.deepEqual(
    parsed.map((quota) => quota.name),
    ["session", "weekly", "mcp_monthly"]
  );
});

test("hidden provider models are filtered from per-model quota rows", () => {
  const quotas = providerLimitUtils.parseQuotaData("antigravity", {
    quotas: {
      "gpt-oss-120b-medium": { used: 2, total: 100, remainingPercentage: 98 },
      "gemini-3.5-pro": { used: 10, total: 100, remainingPercentage: 90 },
      credits: { remaining: 42 },
    },
  });
  const hidden = providerLimitUtils.collectHiddenQuotaModelIds("antigravity", {
    models: [{ id: "antigravity/gpt-oss-120b-medium", isHidden: true }],
    modelCompatOverrides: [{ id: "gemini-3.7-flash", isHidden: true }],
  });
  const visible = providerLimitUtils.filterHiddenModelQuotas("antigravity", quotas, hidden);

  assert.deepEqual(
    visible.map((quota) => quota.modelKey || quota.name),
    ["gemini-3.5-pro", "credits"]
  );
});

test("hidden quota filtering keeps non-model provider quota rows", () => {
  const quotas = [
    { name: "weekly", used: 2, total: 100 },
    { name: "credits", isCredits: true, remaining: 10 },
  ];
  const hidden = providerLimitUtils.collectHiddenQuotaModelIds("antigravity", {
    modelCompatOverrides: [{ id: "weekly", isHidden: true }],
  });

  assert.deepEqual(
    providerLimitUtils.filterHiddenModelQuotas("antigravity", quotas, hidden),
    quotas
  );
});

test("dashboard i18n keys used by OrFallback helpers exist in en.json", () => {
  const enPath = path.resolve("src/i18n/messages/en.json");
  const messages = JSON.parse(readFileSync(enPath, "utf8"));

  const required: Array<[string, string]> = [
    ["combos", "emailVisibilityHint"],
    ["combos", "configOnlyStatus"],
    ["settings", "codexFastTierTierLabel"],
    ["providers", "antigravityClientProfileLabel"],
    ["providers", "codexFastTierActiveChip"],
    ["cache", "loadingCacheAria"],
    ["costs", "legacyFreeLabel"],
    ["contextCaveman", "inputCompressionTitle"],
    ["contextCaveman", "inputCompressionDesc"],
    ["providers", "tierFast"],
  ];

  for (const [ns, key] of required) {
    const value = messages[ns]?.[key];
    assert.equal(typeof value, "string", `${ns}.${key} should be defined in en.json`);
    assert.ok(!value.startsWith("__MISSING__:"), `${ns}.${key} should not be a placeholder`);
  }
});

test("usage namespace includes Provider Limits UI translation keys", () => {
  const enPath = path.resolve("src/i18n/messages/en.json");
  const messages = JSON.parse(readFileSync(enPath, "utf8"));
  const usage = messages.usage;

  for (const key of [
    "statTotal",
    "statCritical",
    "statAlert",
    "statHealthy",
    "filterPurchaseTypeLabel",
    "filterTierLabel",
    "purchaseAll",
    "purchaseOauthSub",
    "purchaseOauthFree",
    "purchaseApiKey",
    "tierLite",
    "resetsIn",
    "editCutoffs",
    "forceRefresh",
    "resetCreditsLabel",
    "redeemResetCredit",
    "manageResetCredits",
    "viewResetCredits",
    "resetCreditsModalTitle",
    "resetCreditsModalExplainer",
    "resetCreditsLoadFailed",
    "resetCreditsDetailsUnavailable",
    "noResetCreditsAvailable",
    "resetCreditDefaultTitle",
    "resetCreditExpiresFirst",
    "resetCreditExpiresAt",
    "resetCreditNoExpiry",
    "redeemThisResetCredit",
    "confirmRedeemResetCreditTitle",
    "confirmRedeemResetCredit",
    "confirmRedeemResetCreditButton",
    "resetCreditRedeemed",
    "resetCreditRedeemFailed",
  ]) {
    assert.equal(typeof usage[key], "string", `usage.${key} should be defined in en.json`);
    assert.ok(!usage[key].startsWith("__MISSING__:"), `usage.${key} should not be a placeholder`);
  }
});

test("provider quota auto-refresh settings are accepted by the settings schema", () => {
  const result = settingsSchemas.updateSettingsSchema.safeParse({
    autoRefreshProviderQuota: true,
    autoRefreshProviderQuotaInterval: 180,
  });

  assert.equal(result.success, true);
});

test("catalog-hidden Gemini models are filtered on quota.model and modelQuotas keys without legacy quotas resurrection", () => {
  const makeWin = (
    name: "rpm" | "tpm" | "rpd",
    used: number,
    total: number,
    model: string,
    resetAt = "2026-11-26T00:00:00.000Z"
  ) => ({
    name,
    displayName: name.toUpperCase(),
    model,
    used,
    total,
    remaining: Math.max(0, total - used),
    remainingPercentage: ((total - used) / total) * 100,
    resetAt,
    unlimited: false,
    fractionReported: true,
    quotaSource: GEMINI_AI_STUDIO_QUOTA_SOURCE,
  });

  const hidden = providerLimitUtils.collectHiddenQuotaModelIds("gemini", {
    models: [{ id: "gemini/gemini-3.5-flash-lite", isHidden: true }],
  });

  // 1. filterHiddenModelQuotas checks quota.model (as produced by parseGemini)
  const parsedPrimary = providerLimitUtils.parseQuotaData("gemini", {
    model: "gemini-3.5-flash-lite",
    quotas: {
      rpm: makeWin("rpm", 1, 15, "gemini-3.5-flash-lite"),
      tpm: makeWin("tpm", 500, 250_000, "gemini-3.5-flash-lite"),
      rpd: makeWin("rpd", 10, 500, "gemini-3.5-flash-lite"),
    },
  });
  assert.equal(parsedPrimary.length, 3);
  assert.deepEqual(
    providerLimitUtils.filterHiddenModelQuotas("gemini", parsedPrimary, hidden),
    [],
    "filterHiddenModelQuotas must exclude rows matching quota.model"
  );

  // 2. filterHiddenModelQuotasMap handles bare and provider/-prefixed keys
  const rawModelQuotas = {
    "gemini-3.5-flash-lite": {
      rpm: makeWin("rpm", 1, 15, "gemini-3.5-flash-lite"),
      tpm: makeWin("tpm", 500, 250_000, "gemini-3.5-flash-lite"),
      rpd: makeWin("rpd", 10, 500, "gemini-3.5-flash-lite"),
    },
    "gemini/gemini-3.5-flash-lite": {
      rpm: makeWin("rpm", 1, 15, "gemini-3.5-flash-lite"),
      tpm: makeWin("tpm", 500, 250_000, "gemini-3.5-flash-lite"),
      rpd: makeWin("rpd", 10, 500, "gemini-3.5-flash-lite"),
    },
    "gemini-embedding-2": {
      rpm: makeWin("rpm", 2, 100, "gemini-embedding-2"),
      tpm: makeWin("tpm", 400, 30_000, "gemini-embedding-2"),
      rpd: makeWin("rpd", 5, 1_000, "gemini-embedding-2"),
    },
  };
  // Also test when hiddenModelIds only carries the unprefixed model id while key is prefixed
  const filteredMap = providerLimitUtils.filterHiddenModelQuotasMap("gemini", rawModelQuotas, [
    "gemini-3.5-flash-lite",
  ]) as Record<string, unknown>;
  assert.deepEqual(Object.keys(filteredMap), ["gemini-embedding-2"]);

  // 3. extractConnectionGeminiModelWindows NEVER restores hidden primary from legacy quotas when modelQuotas is present
  const extractedWithSecondary = geminiAggregation.extractConnectionGeminiModelWindows({
    model: "gemini-3.5-flash-lite",
    quotas: parsedPrimary,
    modelQuotas: filteredMap,
  });
  assert.deepEqual([...extractedWithSecondary.keys()], ["gemini-embedding-2"]);

  // Even when modelQuotas is {} (all models catalog-hidden), legacy quotas must NOT resurrect primary
  const extractedAllHidden = geminiAggregation.extractConnectionGeminiModelWindows({
    model: "gemini-3.5-flash-lite",
    quotas: parsedPrimary,
    modelQuotas: {},
  });
  assert.equal(extractedAllHidden.size, 0);
});

test("connection status and soonest-reset helpers include secondary Gemini models and honor quotaVisibility", () => {
  const nowMs = Date.parse("2026-11-25T12:00:00.000Z");
  const makeWin = (
    name: "rpm" | "tpm" | "rpd",
    used: number,
    total: number,
    model: string,
    resetAt: string | null
  ) => ({
    name,
    displayName: name.toUpperCase(),
    model,
    used,
    total,
    remaining: Math.max(0, total - used),
    remainingPercentage: ((total - used) / total) * 100,
    resetAt,
    unlimited: false,
    fractionReported: true,
    quotaSource: GEMINI_AI_STUDIO_QUOTA_SOURCE,
  });

  const conn = { id: "gem-sec", provider: "gemini", authType: "apikey", isActive: true };
  // Primary flash-lite is healthy (ok), secondary embedding-2 has exhausted RPD (critical) and earlier rolling reset
  const entry = {
    model: "gemini-3.5-flash-lite",
    quotas: [
      makeWin("rpm", 1, 15, "gemini-3.5-flash-lite", null),
      makeWin("tpm", 1_000, 250_000, "gemini-3.5-flash-lite", null),
      makeWin("rpd", 10, 500, "gemini-3.5-flash-lite", "2026-11-26T00:00:00.000Z"),
    ],
    modelQuotas: {
      "gemini-3.5-flash-lite": {
        rpm: makeWin("rpm", 1, 15, "gemini-3.5-flash-lite", null),
        tpm: makeWin("tpm", 1_000, 250_000, "gemini-3.5-flash-lite", null),
        rpd: makeWin("rpd", 10, 500, "gemini-3.5-flash-lite", "2026-11-26T00:00:00.000Z"),
      },
      "gemini-embedding-2": {
        rpm: makeWin("rpm", 5, 100, "gemini-embedding-2", "2026-11-25T12:00:15.000Z"),
        tpm: makeWin("tpm", 1_000, 30_000, "gemini-embedding-2", "2026-11-25T12:00:25.000Z"),
        rpd: makeWin("rpd", 1_000, 1_000, "gemini-embedding-2", "2026-11-26T00:00:00.000Z"),
      },
    },
  };

  assert.equal(
    providerLimitUtils.getConnectionQuotaStatus(conn, entry),
    "critical",
    "exhausted secondary Gemini model must promote connection status to critical"
  );
  assert.equal(
    providerLimitUtils.getConnectionSoonestResetMs(conn, entry, undefined, nowMs),
    Date.parse("2026-11-25T12:00:15.000Z"),
    "soonest reset must consider secondary Gemini model windows"
  );

  // Hiding RPD via quotaVisibility drops the only critical window, reverting status to ok
  assert.equal(
    providerLimitUtils.getConnectionQuotaStatus(conn, entry, {
      gemini: { hidden: ["rpd"] },
    }),
    "ok"
  );

  // All catalog-hidden (modelQuotas: {}) -> empty (does NOT fall back to legacy quotas)
  assert.equal(
    providerLimitUtils.getConnectionQuotaStatus(conn, {
      ...entry,
      modelQuotas: {},
    }),
    "empty"
  );

  // Non-gemini connection still evaluates quotas array with quotaVisibility
  const codexConn = { id: "cx-1", provider: "codex", authType: "oauth", isActive: true };
  const codexEntry = {
    quotas: [
      { name: "session", remainingPercentage: 10, resetAt: "2026-11-25T13:00:00.000Z" },
      { name: "weekly", remainingPercentage: 90, resetAt: "2026-11-30T00:00:00.000Z" },
    ],
  };
  assert.equal(providerLimitUtils.getConnectionQuotaStatus(codexConn, codexEntry), "critical");
  assert.equal(
    providerLimitUtils.getConnectionQuotaStatus(codexConn, codexEntry, {
      codex: { hidden: ["session"] },
    }),
    "ok"
  );
  assert.equal(
    providerLimitUtils.getConnectionSoonestResetMs(
      codexConn,
      codexEntry,
      { codex: { hidden: ["session"] } },
      nowMs
    ),
    Date.parse("2026-11-30T00:00:00.000Z")
  );
});
