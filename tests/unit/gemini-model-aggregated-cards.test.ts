import test from "node:test";
import assert from "node:assert/strict";
import fs, { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

process.env.APP_LOG_TO_FILE ||= "false";
const originalDataDir = process.env.DATA_DIR;
const createdDataDir = fs.mkdtempSync(
  path.join(os.tmpdir(), "omniroute-gemini-model-aggregated-cards-")
);
process.env.DATA_DIR = createdDataDir;

const core = await import("../../src/lib/db/core.ts");
core.resetDbInstance();

const { saveRequestUsage } = await import("../../src/lib/usage/usageHistory.ts");
const geminiUsage = await import("../../open-sse/services/usage/gemini-ai-studio.ts");
const tracker = await import("../../open-sse/services/geminiRateLimitTracker.ts");
const cutoffScope = await import("../../open-sse/services/quotaCutoffScope.ts");
const genericFetcher = await import("../../open-sse/services/genericQuotaFetcher.ts");
const quotaCache = await import("../../src/domain/quotaCache.ts");
const geminiQuotaUtils = await import("../../src/shared/utils/geminiAiStudioQuota.ts");
const providerLimits = await import("../../src/lib/usage/providerLimits.ts");
const providerLimitsCache = await import("../../src/lib/usage/providerLimitsCache.ts");
const providerLimitsDb = await import("../../src/lib/db/providerLimits.ts");
const providersDb = await import("../../src/lib/db/providers.ts");
const providerLimitUtils =
  await import("../../src/app/(dashboard)/dashboard/usage/components/ProviderLimits/utils.tsx");

const aggregation = await import("../../src/shared/utils/geminiModelAggregation.ts");
const { default: GeminiModelQuotaCard } =
  await import("../../src/app/(dashboard)/dashboard/usage/components/ProviderLimits/GeminiModelQuotaCard.tsx");

const {
  GEMINI_AI_STUDIO_QUOTA_SOURCE,
  getGeminiAiStudioUsage,
  resetGeminiAiStudioUsageCacheForTests,
} = geminiUsage;

interface RateLimitEntry {
  rpm: number;
  rpd: number;
  tpm: number;
}

const RATE_LIMITS_URL = new URL("../../open-sse/config/geminiRateLimits.json", import.meta.url);
const LIVE_RATE_LIMITS = JSON.parse(readFileSync(RATE_LIMITS_URL, "utf8")) as Record<
  string,
  RateLimitEntry
>;

function clearTables(): void {
  const db = core.getDbInstance();
  db.prepare("DELETE FROM usage_history").run();
  db.prepare("DELETE FROM provider_connections").run();
  db.prepare("DELETE FROM key_value WHERE namespace = 'providerLimitsCache'").run();
}

async function recordUsage(entry: {
  provider?: string;
  connectionId: string;
  model: string;
  timestamp: string;
  inputTokens?: number;
}): Promise<void> {
  await saveRequestUsage({
    provider: entry.provider ?? "gemini",
    connectionId: entry.connectionId,
    model: entry.model,
    timestamp: entry.timestamp,
    tokens: {
      input: entry.inputTokens ?? 0,
      output: 10,
      cacheRead: 0,
      cacheCreation: 0,
      reasoning: 0,
    },
    success: true,
  });
}

function makeWindow(
  name: "rpm" | "tpm" | "rpd",
  used: number,
  total: number,
  resetAt: string | null,
  model: string
) {
  const remaining = Math.max(0, total - used);
  const remainingPercentage = total > 0 ? Math.max(0, Math.min(100, (remaining / total) * 100)) : 0;
  return {
    name,
    displayName: name.toUpperCase() as "RPM" | "TPM" | "RPD",
    model,
    used,
    total,
    remaining,
    remainingPercentage,
    resetAt,
    unlimited: false,
    fractionReported: true,
    quotaSource: GEMINI_AI_STUDIO_QUOTA_SOURCE,
  };
}

function makeWindowSet(
  model: string,
  rpm: [number, number, string | null],
  tpm: [number, number, string | null],
  rpd: [number, number, string | null]
) {
  return {
    rpm: makeWindow("rpm", rpm[0], rpm[1], rpm[2], model),
    tpm: makeWindow("tpm", tpm[0], tpm[1], tpm[2], model),
    rpd: makeWindow("rpd", rpd[0], rpd[1], rpd[2], model),
  };
}

function makeQuotaEntry(
  model: string,
  rpm: [number, number, string | null],
  tpm: [number, number, string | null],
  rpd: [number, number, string | null],
  asArray = false
) {
  const set = makeWindowSet(model, rpm, tpm, rpd);
  return { plan: "Free Tier", model, quotas: asArray ? Object.values(set) : set };
}

function makeGeminiConnection(id: string, name: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    provider: "gemini",
    authType: "apikey",
    name,
    isActive: true,
    ...overrides,
  };
}

test.beforeEach(() => {
  resetGeminiAiStudioUsageCacheForTests();
  tracker.resetCounters();
  quotaCache.__clearForTests();
  clearTables();
});

test.after(() => {
  resetGeminiAiStudioUsageCacheForTests();
  tracker.resetCounters();
  quotaCache.stopBackgroundRefresh();
  quotaCache.__clearForTests();
  core.resetDbInstance();
  if (originalDataDir === undefined) {
    delete process.env.DATA_DIR;
  } else {
    process.env.DATA_DIR = originalDataDir;
  }
  fs.rmSync(createdDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

// ── (a) Count-based aggregation: SUMS, NEVER averaged percentages ────────────

test("aggregates 7 AI Studio accounts serving gemini-3.5-flash-lite into ONE card with count-based sums (RPD=3,500, TPM=1,750,000, RPM=105)", () => {
  const flashLite = LIVE_RATE_LIMITS["gemini-3.5-flash-lite"];
  assert.equal(flashLite.rpd, 500);
  assert.equal(flashLite.tpm, 250_000);
  assert.equal(flashLite.rpm, 15);

  // Mirror the live Issue #40 observation: 7 accounts, RPD bars 71-84% left (80..145 used of 500 each)
  const rpdUsages = [145, 130, 120, 110, 100, 95, 80];
  const tpmUsages = [10_000, 20_000, 30_000, 40_000, 50_000, 60_000, 70_000];
  const rpmUsages = [2, 1, 3, 0, 4, 2, 1];
  const dayReset = "2026-11-26T08:00:00.000Z";

  const connections = rpdUsages.map((_, idx) =>
    makeGeminiConnection(`gem-${idx + 1}`, `AI Studio Key #${idx + 1}`)
  );
  const quotaData: Record<string, unknown> = {};
  for (let i = 0; i < 7; i += 1) {
    const minReset =
      rpmUsages[i] > 0 ? `2026-11-25T12:00:${String(15 + i * 5).padStart(2, "0")}.000Z` : null;
    quotaData[connections[i].id] = {
      plan: "Free Tier",
      model: "gemini-3.5-flash-lite",
      quotas: [
        makeWindow("rpm", rpmUsages[i], flashLite.rpm, minReset, "gemini-3.5-flash-lite"),
        makeWindow("tpm", tpmUsages[i], flashLite.tpm, minReset, "gemini-3.5-flash-lite"),
        makeWindow("rpd", rpdUsages[i], flashLite.rpd, dayReset, "gemini-3.5-flash-lite"),
      ],
    };
  }

  const cards = aggregation.aggregateGeminiModelCards(connections, quotaData);
  assert.equal(cards.length, 1, "7 accounts on the same model must collapse into 1 card");

  const card = cards[0];
  assert.equal(card.model, "gemini-3.5-flash-lite");
  assert.equal(card.plan, "Free Tier");
  assert.equal(card.activeAccounts, 7);
  assert.equal(card.totalAccounts, 7);
  assert.equal(card.headerSummary, "7 active / 7 accounts");

  assert.deepEqual(
    card.windows.map((w: { name: string }) => w.name),
    ["rpm", "tpm", "rpd"],
    "fixed RPM -> TPM -> RPD window order"
  );

  // RPM: sum(2,1,3,0,4,2,1) = 13 / (15 * 7 = 105)
  assert.equal(card.windowsByKey.rpm.used, 13);
  assert.equal(card.windowsByKey.rpm.total, 105);
  assert.equal(card.windowsByKey.rpm.remaining, 92);
  assert.ok(Math.abs(card.windowsByKey.rpm.remainingPercentage - (92 / 105) * 100) < 1e-9);

  // TPM: sum(10k..70k) = 280,000 / (250,000 * 7 = 1,750,000)
  assert.equal(card.windowsByKey.tpm.used, 280_000);
  assert.equal(card.windowsByKey.tpm.total, 1_750_000);
  assert.equal(card.windowsByKey.tpm.remaining, 1_470_000);
  assert.ok(
    Math.abs(card.windowsByKey.tpm.remainingPercentage - (1_470_000 / 1_750_000) * 100) < 1e-9
  );

  // RPD: sum(145,130,120,110,100,95,80) = 780 / (500 * 7 = 3,500)
  assert.equal(card.windowsByKey.rpd.used, 780);
  assert.equal(card.windowsByKey.rpd.total, 3_500);
  assert.equal(card.windowsByKey.rpd.remaining, 2_720);
  assert.ok(Math.abs(card.windowsByKey.rpd.remainingPercentage - (2_720 / 3_500) * 100) < 1e-9);

  assert.equal(card.accounts.length, 7);
});

test("derives aggregated percentage strictly from summed counts, NEVER arithmetic mean of per-account percentages", () => {
  // Account 1: 100 / 100 RPD (0% remaining)
  // Account 2: 0 / 900 RPD (100% remaining)
  // Averaged percentage would be (0 + 100) / 2 = 50% (WRONG)
  // Count-based ratio is (900 / 1000) * 100 = 90% (CORRECT)
  const connections = [
    makeGeminiConnection("het-1", "Small Key"),
    makeGeminiConnection("het-2", "Large Key"),
  ];
  const quotaData = {
    "het-1": {
      model: "gemini-3.5-flash-lite",
      quotas: makeWindowSet(
        "gemini-3.5-flash-lite",
        [10, 10, "2026-11-25T12:00:20.000Z"],
        [50_000, 50_000, "2026-11-25T12:00:20.000Z"],
        [100, 100, "2026-11-26T08:00:00.000Z"]
      ),
    },
    "het-2": {
      plan: "Google AI Studio",
      model: "gemini-3.5-flash-lite",
      quotas: makeWindowSet(
        "gemini-3.5-flash-lite",
        [0, 90, null],
        [100_000, 450_000, "2026-11-25T12:00:45.000Z"],
        [0, 900, "2026-11-26T08:00:00.000Z"]
      ),
    },
  };

  const cards = aggregation.aggregateGeminiModelCards(connections, quotaData);
  assert.equal(cards.length, 1);
  assert.equal(cards[0].plan, "Free Tier");

  const { rpm, tpm, rpd } = cards[0].windowsByKey;
  assert.equal(rpd.used, 100);
  assert.equal(rpd.total, 1_000);
  assert.equal(rpd.remaining, 900);
  assert.equal(rpd.remainingPercentage, 90, "must be 90% (900/1000), NOT averaged 50%");

  assert.equal(rpm.used, 10);
  assert.equal(rpm.total, 100);
  assert.equal(rpm.remaining, 90);
  assert.equal(rpm.remainingPercentage, 90, "must be 90% (90/100), NOT averaged 50%");

  // TPM: used = 150k, total = 500k, remaining = 350k -> 70% (vs averaged (0 + 77.78)/2 = 38.89%)
  assert.equal(tpm.used, 150_000);
  assert.equal(tpm.total, 500_000);
  assert.equal(tpm.remaining, 350_000);
  assert.equal(tpm.remainingPercentage, 70, "must be 70% (350k/500k), NOT averaged ~38.9%");
});

// ── (b) <= 1 card per in-scope model, multi-model keys, active/inactive/errored headers ─

test("renders <= 1 card per in-scope model across multi-model connections and excludes out-of-scope models", async () => {
  const nowMs = Date.parse("2026-11-25T15:00:00.000Z");

  // 7 accounts serving multiple in-scope models + out-of-scope models (lyria, zero-limit pro)
  const inScopeModels = [
    "gemini-3.5-flash-lite",
    "gemini-3.1-flash-lite",
    "gemma-4-26b-a4b-it",
    "gemma-4-31b-it",
    "gemini-embedding-001",
    "gemini-embedding-2",
    "gemini-decision-1",
  ];

  const connections = Array.from({ length: 7 }, (_, i) =>
    makeGeminiConnection(`multi-${i + 1}`, `Account ${i + 1}`)
  );

  for (let i = 0; i < connections.length; i += 1) {
    const connId = connections[i].id;
    const samples: Array<[string, number, number]> = [
      ["gemini-3.5-flash-lite", 20_000 + i * 1_000, 1_000 * (i + 1)],
      ...(i % 2 === 0
        ? ([
            ["gemini-embedding-2", 10_000 + i * 500, 500],
            ["gemma-4-31b-it", 5_000, 200],
          ] as Array<[string, number, number]>)
        : ([
            ["gemini-3.1-flash-lite", 8_000, 400],
            ["gemma-4-26b-a4b-it", 7_000, 300],
            ["gemini-embedding-001", 6_000, 250],
            ["gemini-decision-1", 4_000, 150],
          ] as Array<[string, number, number]>)),
      // Out-of-scope models must NEVER generate cards
      ["lyria-3-clip", 2_000, 999],
      ["gemini-2.5-pro", 1_000, 999],
    ];
    for (const [model, ageMs, inputTokens] of samples) {
      await recordUsage({
        connectionId: connId,
        model,
        timestamp: new Date(nowMs - ageMs).toISOString(),
        inputTokens,
      });
    }
  }

  // Fetch per-connection usage via getGeminiAiStudioUsage and round-trip through ProviderLimitsCacheEntry
  const quotaData: Record<string, unknown> = {};
  for (const conn of connections) {
    const usageResult = await getGeminiAiStudioUsage(conn.id, conn, { nowMs });
    const cacheEntry = providerLimitsCache.toProviderLimitsCacheEntry(
      usageResult as unknown as Record<string, unknown>,
      "manual",
      new Date(nowMs).toISOString()
    );
    providerLimitsDb.setProviderLimitsCache(conn.id, cacheEntry);
    const loaded = providerLimitsDb.getProviderLimitsCache(conn.id);
    assert.ok(loaded);
    quotaData[conn.id] = {
      quotas: providerLimitUtils.parseQuotaData("gemini", loaded),
      plan: loaded.plan,
      model: loaded.model,
      modelQuotas: loaded.modelQuotas ?? null,
      raw: loaded,
    };
  }

  const cards = aggregation.aggregateGeminiModelCards(connections, quotaData);
  const renderedModels = cards.map((c: { model: string }) => c.model);

  // At most 1 card per in-scope model (7 cards, NEVER 49!)
  assert.equal(cards.length, inScopeModels.length);
  assert.equal(new Set(renderedModels).size, renderedModels.length, "no duplicate model cards");
  for (const model of inScopeModels) {
    assert.ok(renderedModels.includes(model), `expected card for ${model}`);
  }
  assert.equal(renderedModels.includes("lyria-3-clip"), false, "Lyria must remain out-of-scope");
  assert.equal(
    renderedModels.includes("gemini-2.5-pro"),
    false,
    "zero-limit Pro must remain out-of-scope"
  );

  // Verify flash-lite aggregated across ALL 7 accounts even though most recent model on some keys differed
  const flashLiteCard = cards.find((c: { model: string }) => c.model === "gemini-3.5-flash-lite");
  assert.ok(flashLiteCard);
  assert.equal(flashLiteCard.activeAccounts, 7);
  assert.equal(flashLiteCard.totalAccounts, 7);
  assert.equal(flashLiteCard.headerSummary, "7 active / 7 accounts");
  assert.equal(flashLiteCard.windowsByKey.rpd.total, 500 * 7);
  assert.equal(flashLiteCard.windowsByKey.rpd.used, 7);
  assert.equal(flashLiteCard.windowsByKey.tpm.total, 250_000 * 7);
  assert.equal(flashLiteCard.windowsByKey.tpm.used, 28_000); // 1k + 2k + ... + 7k
});

test("header reports N active / M accounts accurately across active, inactive, exhausted, and errored accounts", () => {
  const dayReset = "2026-11-26T00:00:00.000Z";
  const connections = [
    makeGeminiConnection("c-active-1", "Active Healthy", { isActive: true }),
    makeGeminiConnection("c-active-2", "Active Exhausted", { isActive: true }),
    makeGeminiConnection("c-inactive", "Paused Key", { isActive: false }),
    makeGeminiConnection("c-errored", "Errored Key", { isActive: true }),
  ];

  const quotaData = {
    "c-active-1": makeQuotaEntry(
      "gemini-3.5-flash-lite",
      [2, 15, "2026-11-25T12:00:30.000Z"],
      [10_000, 250_000, "2026-11-25T12:00:30.000Z"],
      [100, 500, dayReset]
    ),
    "c-active-2": makeQuotaEntry(
      "gemini-3.5-flash-lite",
      [15, 15, "2026-11-25T12:00:15.000Z"],
      [250_000, 250_000, "2026-11-25T12:00:15.000Z"],
      [500, 500, dayReset]
    ),
    "c-inactive": makeQuotaEntry(
      "gemini-3.5-flash-lite",
      [5, 15, "2026-11-25T12:00:10.000Z"],
      [50_000, 250_000, "2026-11-25T12:00:10.000Z"],
      [250, 500, dayReset]
    ),
    "c-errored": makeQuotaEntry(
      "gemini-3.5-flash-lite",
      [1, 15, "2026-11-25T12:00:25.000Z"],
      [5_000, 250_000, "2026-11-25T12:00:25.000Z"],
      [10, 500, dayReset]
    ),
  };

  const cards = aggregation.aggregateGeminiModelCards(connections, quotaData, {
    errors: { "c-errored": "HTTP 500: usage lookup failed" },
  });

  assert.equal(cards.length, 1);
  const card = cards[0];

  // 2 active non-errored accounts (c-active-1 + c-active-2) out of 4 total accounts
  assert.equal(card.activeAccounts, 2);
  assert.equal(card.totalAccounts, 4);
  assert.equal(card.exhaustedAccounts, 1);
  assert.equal(card.headerSummary, "2 active / 4 accounts");

  // Active pool sums ONLY active non-errored accounts (c-active-1 + c-active-2)
  assert.equal(card.windowsByKey.rpd.used, 600);
  assert.equal(card.windowsByKey.rpd.total, 1_000);
  assert.equal(card.windowsByKey.rpd.remaining, 400);
  assert.equal(card.windowsByKey.rpd.remainingPercentage, 40);

  // Drill-down retains ALL 4 accounts without information loss
  assert.equal(card.accounts.length, 4);
  const pausedRow = card.accounts.find(
    (a: { connectionId: string }) => a.connectionId === "c-inactive"
  );
  assert.ok(pausedRow);
  assert.equal(pausedRow.isActive, false);
  const erroredRow = card.accounts.find(
    (a: { connectionId: string }) => a.connectionId === "c-errored"
  );
  assert.ok(erroredRow);
  assert.equal(erroredRow.error, "HTTP 500: usage lookup failed");
});

// ── (c) Per-window resetAt semantics ─────────────────────────────────────────

test("per-window resetAt picks earliest reset among accounts with remaining capacity, and falls back to max reset when pool is exhausted", () => {
  // 1. Mixed capacity: Account A is exhausted (earliest timestamp T+10s),
  //    Account B has remaining capacity (T+30s), Account C has remaining capacity (T+50s).
  //    Must pick T+30s (earliest among accounts with remaining > 0), NOT T+10s from exhausted Account A!
  const mixedReset = aggregation.aggregateGeminiWindowResetAt([
    { remaining: 0, resetAt: "2026-11-25T12:00:10.000Z" },
    { remaining: 5, resetAt: "2026-11-25T12:00:50.000Z" },
    { remaining: 3, resetAt: "2026-11-25T12:00:30.000Z" },
  ]);
  assert.equal(mixedReset, "2026-11-25T12:00:30.000Z");

  // 2. Pool exhausted (every account has remaining === 0):
  //    Must fall back to MAX (latest) resetAt across all accounts!
  const exhaustedReset = aggregation.aggregateGeminiWindowResetAt([
    { remaining: 0, resetAt: "2026-11-25T12:00:15.000Z" },
    { remaining: 0, resetAt: "2026-11-25T12:00:55.000Z" },
    { remaining: 0, resetAt: "2026-11-25T12:00:35.000Z" },
  ]);
  assert.equal(exhaustedReset, "2026-11-25T12:00:55.000Z");

  // 3. Mixed capacity where one account with capacity has null resetAt (0 usage) and another has T+40s:
  const partialNullReset = aggregation.aggregateGeminiWindowResetAt([
    { remaining: 15, resetAt: null },
    { remaining: 8, resetAt: "2026-11-25T12:00:40.000Z" },
  ]);
  assert.equal(partialNullReset, "2026-11-25T12:00:40.000Z");

  // 4. All accounts have remaining capacity and null resetAt (idle rolling 60s window):
  assert.equal(
    aggregation.aggregateGeminiWindowResetAt([
      { remaining: 15, resetAt: null },
      { remaining: 15, resetAt: null },
    ]),
    null
  );

  // 5. Pool exhausted with null / invalid resetAt values -> returns null cleanly without throwing:
  assert.equal(
    aggregation.aggregateGeminiWindowResetAt([
      { remaining: 0, resetAt: null },
      { remaining: 0, resetAt: "not-a-timestamp" },
    ]),
    null
  );

  // 6. Single account (with capacity and exhausted):
  assert.equal(
    aggregation.aggregateGeminiWindowResetAt([
      { remaining: 4, resetAt: "2026-11-25T12:00:22.000Z" },
    ]),
    "2026-11-25T12:00:22.000Z"
  );
  assert.equal(
    aggregation.aggregateGeminiWindowResetAt([
      { remaining: 0, resetAt: "2026-11-25T12:00:22.000Z" },
    ]),
    "2026-11-25T12:00:22.000Z"
  );

  // 7. Empty list -> null:
  assert.equal(aggregation.aggregateGeminiWindowResetAt([]), null);
});

// ── (d) Expandable per-account drill-down completeness & UI rendering ────────

test("GeminiModelQuotaCard renders one aggregated card with N active / M accounts header, count-based totals, and expandable per-account drill-down", () => {
  const nowMs = Date.parse("2026-11-25T12:00:00.000Z");
  const connections = [
    makeGeminiConnection("ui-1", "Studio Alpha"),
    makeGeminiConnection("ui-2", "Studio Beta"),
    makeGeminiConnection("ui-3", "Studio Gamma", { isActive: false }),
  ];
  const quotaData = {
    "ui-1": makeQuotaEntry(
      "gemini-3.5-flash-lite",
      [4, 15, "2026-11-25T12:00:25.000Z"],
      [50_000, 250_000, "2026-11-25T12:00:25.000Z"],
      [120, 500, "2026-11-26T00:00:00.000Z"],
      true
    ),
    "ui-2": makeQuotaEntry(
      "gemini-3.5-flash-lite",
      [6, 15, "2026-11-25T12:00:40.000Z"],
      [100_000, 250_000, "2026-11-25T12:00:40.000Z"],
      [280, 500, "2026-11-26T00:00:00.000Z"],
      true
    ),
    "ui-3": makeQuotaEntry(
      "gemini-3.5-flash-lite",
      [0, 15, null],
      [0, 250_000, null],
      [50, 500, "2026-11-26T00:00:00.000Z"],
      true
    ),
  };

  const cards = aggregation.aggregateGeminiModelCards(connections, quotaData, {
    lastRefreshedAt: {
      "ui-1": "2026-11-25T11:59:55.000Z",
      "ui-2": "2026-11-25T11:59:58.000Z",
    },
    nowMs,
  });
  assert.equal(cards.length, 1);

  // Collapsed by default: top-level card renders header + aggregated counts, drill-down hidden
  const collapsedHtml = renderToStaticMarkup(
    React.createElement(GeminiModelQuotaCard, {
      card: cards[0],
      emailsVisible: true,
      loading: false,
      onRefreshAccount: () => {},
      onRefreshModel: () => {},
      onToggleActive: () => {},
      togglingActiveId: null,
      nowMs,
    })
  );
  assert.ok(collapsedHtml.includes("gemini-3.5-flash-lite"), "shows model title");
  assert.ok(collapsedHtml.includes("2 active / 3 accounts"), "shows N active / M accounts header");
  assert.ok(collapsedHtml.includes("400 / 1,000"), "shows summed RPD used / total");
  assert.ok(collapsedHtml.includes("150,000 / 500,000"), "shows summed TPM used / total");
  assert.ok(collapsedHtml.includes("10 / 30"), "shows summed RPM used / total");
  assert.ok(collapsedHtml.includes('aria-expanded="false"'), "drill-down collapsed by default");
  assert.equal(
    collapsedHtml.includes("Studio Alpha"),
    false,
    "per-account rows hidden until expanded"
  );

  // Expanded drill-down: shows every serving account's name, used/total/remaining, and own resetAt
  const expandedHtml = renderToStaticMarkup(
    React.createElement(GeminiModelQuotaCard, {
      card: cards[0],
      emailsVisible: true,
      loading: false,
      defaultExpanded: true,
      onRefreshAccount: () => {},
      onRefreshModel: () => {},
      onToggleActive: () => {},
      togglingActiveId: null,
      nowMs,
    })
  );
  assert.ok(expandedHtml.includes('aria-expanded="true"'), "drill-down marked expanded");
  assert.ok(expandedHtml.includes("Studio Alpha"), "shows Account 1 name");
  assert.ok(expandedHtml.includes("Studio Beta"), "shows Account 2 name");
  assert.ok(expandedHtml.includes("Studio Gamma"), "shows Inactive Account 3 name");
  assert.ok(expandedHtml.includes("120 / 500"), "shows Account 1 RPD used / total");
  assert.ok(expandedHtml.includes("280 / 500"), "shows Account 2 RPD used / total");
  assert.ok(
    expandedHtml.includes("380 left") || expandedHtml.includes("380"),
    "shows Account 1 remaining"
  );
  assert.ok(expandedHtml.includes("25s"), "shows Account 1 own rolling reset countdown");
  assert.ok(expandedHtml.includes("40s"), "shows Account 2 own rolling reset countdown");
  assert.ok(expandedHtml.includes("12h 0m"), "shows RPD reset countdown");
});

// ── (e) Enforcement-unchanged regression test (VIEW-ONLY invariant) ──────────

test("aggregated green pool view NEVER alters per-connection pre-dispatch enforcement, cooldowns, or quota cutoffs", async () => {
  const nowMs = Date.parse("2026-11-25T16:00:00.000Z");
  const model = "gemini-2.5-flash"; // RPD = 20, RPM = 5, TPM = 250,000
  const flashLimits = LIVE_RATE_LIMITS[model];

  // Create 3 active free-tier Gemini connections in DB
  type DbConn = { id: string; provider: string; name: string; isActive: boolean; authType: string };
  const makeDbKey = (name: string, apiKey: string) =>
    providersDb.createProviderConnection({
      provider: "gemini",
      authType: "apikey",
      name,
      apiKey,
      isActive: true,
      providerSpecificData: { tier: "free" },
    }) as Promise<DbConn>;
  const [connA, connB, connC] = await Promise.all([
    makeDbKey("Exhausted Key A", "AIza-test-exhausted-a"),
    makeDbKey("Fresh Key B", "AIza-test-fresh-b"),
    makeDbKey("Fresh Key C", "AIza-test-fresh-c"),
  ]);

  // Exhaust Account A's RPD (20/20) in both usage_history and geminiRateLimitTracker;
  // leave Accounts B & C at 0/20 so pool aggregate is GREEN (40/60 = 66.7% remaining!).
  for (let i = 0; i < flashLimits.rpd; i += 1) {
    const tsMs = nowMs - 120_000 - i * 1_000; // older than 60s so RPM=0, RPD=20
    await recordUsage({
      connectionId: connA.id,
      model,
      timestamp: new Date(tsMs).toISOString(),
      inputTokens: 100,
    });
    tracker.incrementDailyRequestCount(model, connA.id, nowMs);
  }
  // Put B & C on the same model with 0 usage via explicit model option
  const usageA = await getGeminiAiStudioUsage(connA.id, connA, { model, nowMs });
  const usageB = await getGeminiAiStudioUsage(connB.id, connB, { model, nowMs });
  const usageC = await getGeminiAiStudioUsage(connC.id, connC, { model, nowMs });

  // Capture pre-dispatch enforcement decisions BEFORE computing/rendering aggregate view
  const beforeCheckA = tracker.checkGeminiPreDispatchLimit(model, {
    connectionId: connA.id,
    tier: "free",
    nowMs,
  });
  const beforeCheckB = tracker.checkGeminiPreDispatchLimit(model, {
    connectionId: connB.id,
    tier: "free",
    nowMs,
  });
  assert.equal(beforeCheckA.allowed, false, "Account A must be blocked pre-dispatch");
  assert.equal(beforeCheckA.errorCode, "GEMINI_RPD_EXHAUSTED");
  assert.equal(beforeCheckB.allowed, true, "Account B must be allowed pre-dispatch");

  // Compute aggregated card and render it
  const cards = aggregation.aggregateGeminiModelCards([connA, connB, connC], {
    [connA.id]: usageA,
    [connB.id]: usageB,
    [connC.id]: usageC,
  });
  assert.equal(cards.length, 1);
  assert.equal(cards[0].windowsByKey.rpd.used, 20);
  assert.equal(cards[0].windowsByKey.rpd.total, 60);
  assert.equal(cards[0].windowsByKey.rpd.remaining, 40);
  assert.ok(
    cards[0].windowsByKey.rpd.remainingPercentage > 60,
    "pool aggregate is green (> 60% remaining)"
  );
  assert.equal(
    providerLimitUtils.worstStatus(cards[0].windows),
    "ok",
    "pool aggregate status is green ok"
  );
  assert.equal(cards[0].exhaustedAccounts, 1, "exhausted account is still surfaced");

  // Render the card to verify rendering has zero side effects
  const html = renderToStaticMarkup(
    React.createElement(GeminiModelQuotaCard, {
      card: cards[0],
      emailsVisible: true,
      loading: false,
      defaultExpanded: true,
      onRefreshAccount: () => {},
      onRefreshModel: () => {},
      onToggleActive: () => {},
      togglingActiveId: null,
      nowMs,
    })
  );
  assert.ok(html.includes("3 active / 3 accounts"));

  // Trigger live providerLimits refresh on Account A as well
  await providerLimits.fetchLiveProviderLimits(connA.id);

  // Verify enforcement decisions AFTER aggregation & rendering are BYTE-IDENTICAL
  const afterCheckA = tracker.checkGeminiPreDispatchLimit(model, {
    connectionId: connA.id,
    tier: "free",
    nowMs,
  });
  const afterCheckB = tracker.checkGeminiPreDispatchLimit(model, {
    connectionId: connB.id,
    tier: "free",
    nowMs,
  });
  assert.deepEqual(
    afterCheckA,
    beforeCheckA,
    "Account A pre-dispatch gate must remain byte-identical"
  );
  assert.deepEqual(
    afterCheckB,
    beforeCheckB,
    "Account B pre-dispatch gate must remain byte-identical"
  );

  // Routing quota cache remains strictly untouched for all Gemini accounts
  assert.equal(quotaCache.getQuotaCache(connA.id), null);
  assert.equal(quotaCache.getQuotaCache(connB.id), null);
  assert.equal(quotaCache.getQuotaCache(connC.id), null);

  // Antigravity cutoff scope evaluator remains byte-identical
  const agyQuota = genericFetcher.convertUsageToQuotaInfo(
    {
      quotas: {
        gemini_weekly: { remainingPercentage: 80, resetAt: "2026-11-30T00:00:00.000Z" },
        claude_gpt_weekly: { remainingPercentage: 0, resetAt: "2026-11-30T00:00:00.000Z" },
      },
    },
    { provider: "antigravity", requestedModel: "gemini-3.5-pro" }
  );
  assert.ok(agyQuota);
  const resolvedAgy = cutoffScope.resolveQuotaCutoffWindows(agyQuota, {
    provider: "antigravity",
    requestedModel: "gemini-3.5-pro",
  });
  assert.equal(resolvedAgy.scoped, true);
  assert.equal(resolvedAgy.family, "gemini");
  assert.ok("gemini_weekly" in resolvedAgy.windows);
  assert.equal("claude_gpt_weekly" in resolvedAgy.windows, false);
});

// ── (f) Non-gemini providers completely unchanged ────────────────────────────

test("non-gemini providers (antigravity, gemini-cli, codex, claude, openai) are never aggregated by model", () => {
  assert.equal(aggregation.shouldAggregateProviderByModel("gemini"), true);
  assert.equal(aggregation.shouldAggregateProviderByModel("GEMINI"), true);

  for (const other of [
    "antigravity",
    "agy",
    "gemini-cli",
    "gemini_cli",
    "gcli",
    "codex",
    "claude",
    "openai",
    "mistral",
  ]) {
    assert.equal(
      aggregation.shouldAggregateProviderByModel(other),
      false,
      `${other} must NOT be aggregated by Gemini model card logic`
    );
  }

  const nonGeminiConns = [
    { id: "agy-1", provider: "antigravity", authType: "oauth", name: "AGY 1", isActive: true },
    { id: "gcli-1", provider: "gemini-cli", authType: "oauth", name: "GCLI 1", isActive: true },
    { id: "codex-1", provider: "codex", authType: "oauth", name: "Codex 1", isActive: true },
  ];
  const nonGeminiQuotaData = {
    "agy-1": {
      plan: "Antigravity",
      quotas: [
        { name: "gemini_5h", remainingPercentage: 80, resetAt: "2026-11-25T18:00:00.000Z" },
        { name: "gemini_weekly", remainingPercentage: 90, resetAt: "2026-11-30T00:00:00.000Z" },
      ],
    },
    "gcli-1": {
      plan: "Gemini CLI",
      quotas: [{ name: "flash", remainingPercentage: 75, resetAt: "2026-11-26T00:00:00.000Z" }],
    },
    "codex-1": {
      plan: "Plus",
      quotas: [
        { name: "session", remainingPercentage: 60, resetAt: "2026-11-25T17:00:00.000Z" },
        { name: "weekly", remainingPercentage: 85, resetAt: "2026-11-30T00:00:00.000Z" },
      ],
    },
  };

  assert.deepEqual(
    aggregation.aggregateGeminiModelCards(nonGeminiConns, nonGeminiQuotaData),
    [],
    "non-gemini providers must produce zero Gemini aggregated model cards"
  );
});

test("exhausted pool card reports 0 remaining, critical status, max resetAt across accounts, and modelQuotas staleness triggers refresh", () => {
  const baseMs = Date.parse("2026-11-25T12:00:00.000Z");
  const connections = [
    makeGeminiConnection("ex-1", "Exhausted 1"),
    makeGeminiConnection("ex-2", "Exhausted 2"),
    makeGeminiConnection("ex-3", "Exhausted 3"),
  ];
  const quotaData = {
    "ex-1": makeQuotaEntry(
      "gemini-3.5-flash-lite",
      [15, 15, "2026-11-25T12:00:15.000Z"],
      [250_000, 250_000, "2026-11-25T12:00:20.000Z"],
      [500, 500, "2026-11-26T00:00:00.000Z"]
    ),
    "ex-2": makeQuotaEntry(
      "gemini-3.5-flash-lite",
      [15, 15, "2026-11-25T12:00:52.000Z"],
      [250_000, 250_000, "2026-11-25T12:00:48.000Z"],
      [500, 500, "2026-11-26T00:00:00.000Z"]
    ),
    "ex-3": makeQuotaEntry(
      "gemini-3.5-flash-lite",
      [15, 15, "2026-11-25T12:00:31.000Z"],
      [250_000, 250_000, "2026-11-25T12:00:31.000Z"],
      [500, 500, "2026-11-26T00:00:00.000Z"]
    ),
  };

  const cards = aggregation.aggregateGeminiModelCards(connections, quotaData);
  assert.equal(cards.length, 1);
  const card = cards[0];
  assert.equal(card.activeAccounts, 3);
  assert.equal(card.totalAccounts, 3);
  assert.equal(card.exhaustedAccounts, 3);
  assert.equal(card.headerSummary, "3 active / 3 accounts");
  assert.equal(providerLimitUtils.worstStatus(card.windows), "critical");

  assert.equal(card.windowsByKey.rpm.used, 45);
  assert.equal(card.windowsByKey.rpm.total, 45);
  assert.equal(card.windowsByKey.rpm.remaining, 0);
  assert.equal(card.windowsByKey.rpm.remainingPercentage, 0);
  assert.equal(card.windowsByKey.rpm.exhausted, true);
  assert.equal(
    card.windowsByKey.rpm.resetAt,
    "2026-11-25T12:00:52.000Z",
    "exhausted pool must fall back to max (latest) resetAt"
  );
  assert.equal(
    card.windowsByKey.tpm.resetAt,
    "2026-11-25T12:00:48.000Z",
    "exhausted pool TPM must fall back to max (latest) resetAt"
  );

  // Stale secondary model window inside modelQuotas must trigger refresh
  const snapshotWithStaleSecondary = {
    fetchedAt: new Date(baseMs - 3_000).toISOString(),
    quotas: makeWindowSet(
      "gemini-3.5-flash-lite",
      [1, 15, new Date(baseMs + 30_000).toISOString()],
      [1_000, 250_000, new Date(baseMs + 30_000).toISOString()],
      [1, 500, "2026-11-26T00:00:00.000Z"]
    ),
    modelQuotas: {
      "gemini-3.5-flash-lite": makeWindowSet(
        "gemini-3.5-flash-lite",
        [1, 15, new Date(baseMs + 30_000).toISOString()],
        [1_000, 250_000, new Date(baseMs + 30_000).toISOString()],
        [1, 500, "2026-11-26T00:00:00.000Z"]
      ),
      "gemini-embedding-2": makeWindowSet(
        "gemini-embedding-2",
        [2, 100, new Date(baseMs - 1_000).toISOString()],
        [500, 30_000, new Date(baseMs + 30_000).toISOString()],
        [2, 1_000, "2026-11-26T00:00:00.000Z"]
      ),
    },
  };
  assert.equal(
    geminiQuotaUtils.isGeminiAiStudioSnapshotStale(snapshotWithStaleSecondary, baseMs),
    true,
    "expired window inside modelQuotas must mark snapshot stale"
  );
});

// ── (g) Round 2 [P2] #1: Pacific-rollover retention of historically used models ──

test("retains historically used secondary in-scope models in modelQuotas and pool totals after Pacific daily reset", async () => {
  const afterMidnightMs = Date.parse("2026-11-26T08:05:00.000Z"); // 00:05 PST Nov 26
  const flashLimits = LIVE_RATE_LIMITS["gemini-3.5-flash-lite"];
  const embLimits = LIVE_RATE_LIMITS["gemini-embedding-2"];

  // Account A used flash-lite yesterday Pacific (even though same UTC date), then embedding-2 more recently
  // plus an out-of-scope model that must remain excluded after rollover.
  await recordUsage({
    connectionId: "rollover-a",
    model: "gemini-3.5-flash-lite",
    timestamp: "2026-11-26T02:00:00.000Z", // 18:00 PST Nov 25
    inputTokens: 1_200,
  });
  await recordUsage({
    connectionId: "rollover-a",
    model: "gemini-embedding-2",
    timestamp: "2026-11-26T07:30:00.000Z", // 23:30 PST Nov 25
    inputTokens: 400,
  });
  await recordUsage({
    connectionId: "rollover-a",
    model: "lyria-3-clip",
    timestamp: "2026-11-26T07:45:00.000Z", // 23:45 PST Nov 25
    inputTokens: 999,
  });

  // Account B used flash-lite today (after Pacific midnight)
  await recordUsage({
    connectionId: "rollover-b",
    model: "gemini-3.5-flash-lite",
    timestamp: "2026-11-26T08:02:00.000Z", // 00:02 PST Nov 26
    inputTokens: 800,
  });

  const connA = makeGeminiConnection("rollover-a", "Rollover Key A");
  const connB = makeGeminiConnection("rollover-b", "Rollover Key B");

  const usageA = await getGeminiAiStudioUsage(connA.id, connA, { nowMs: afterMidnightMs });
  const usageB = await getGeminiAiStudioUsage(connB.id, connB, { nowMs: afterMidnightMs });

  assert.equal(usageA.plan, "Free Tier");
  assert.equal(usageA.model, "gemini-embedding-2");
  assert.ok(usageA.modelQuotas?.["gemini-embedding-2"], "primary recent model retained");
  assert.ok(
    usageA.modelQuotas?.["gemini-3.5-flash-lite"],
    "historically used secondary model must be retained after Pacific midnight rollover"
  );
  assert.equal(
    usageA.modelQuotas?.["lyria-3-clip"],
    undefined,
    "out-of-scope model stays excluded"
  );

  const aFlash = usageA.modelQuotas!["gemini-3.5-flash-lite"];
  assert.equal(aFlash.rpm.used, 0);
  assert.equal(aFlash.tpm.used, 0);
  assert.equal(aFlash.rpd.used, 0);
  assert.equal(aFlash.rpd.total, flashLimits.rpd);
  assert.equal(aFlash.rpd.remaining, flashLimits.rpd);
  assert.equal(aFlash.rpd.resetAt, "2026-11-27T08:00:00.000Z");
  assert.equal(usageA.modelQuotas!["gemini-embedding-2"].rpd.total, embLimits.rpd);

  const cards = aggregation.aggregateGeminiModelCards([connA, connB], {
    [connA.id]: usageA,
    [connB.id]: usageB,
  });
  const flashCard = cards.find((c: { model: string }) => c.model === "gemini-3.5-flash-lite");
  assert.ok(flashCard, "flash-lite aggregated card exists");
  assert.equal(flashCard.plan, "Free Tier");
  assert.equal(flashCard.activeAccounts, 2, "idle rollover account must remain in model pool");
  assert.equal(flashCard.totalAccounts, 2);
  assert.equal(flashCard.windowsByKey.rpd.total, flashLimits.rpd * 2);
  assert.equal(flashCard.windowsByKey.rpd.used, 1);
  assert.equal(flashCard.windowsByKey.rpd.remaining, flashLimits.rpd * 2 - 1);
});
