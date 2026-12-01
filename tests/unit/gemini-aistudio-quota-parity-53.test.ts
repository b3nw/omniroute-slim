/**
 * Issue #53 — Google AI Studio quota tracking parity with upstream 429 reality.
 *
 * 1. Batched embedding items meter N request units (reservation, usage_history, dashboard).
 * 2. A daily 429 co-locks + saturates gemini connections sharing a GCP project.
 * 3. Upstream daily 429 saturates the RPD row, shows 0 remaining, and survives a restart.
 * 4. Aggregated model cards surface exhausted accounts while the pool is still green.
 * 5. Dashboard denominators follow getEffectiveModelLimits (rateLimitOverrides).
 * 6. Gemini lockout keys canonicalize `-preview` aliases.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

process.env.APP_LOG_TO_FILE ||= "false";
const originalDataDir = process.env.DATA_DIR;
const createdDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-issue-53-"));
process.env.DATA_DIR = createdDataDir;

const core = await import("../../src/lib/db/core.ts");
core.resetDbInstance();

const providersDb = await import("../../src/lib/db/providers.ts");
const tracker = await import("../../open-sse/services/geminiRateLimitTracker.ts");
const fallback = await import("../../open-sse/services/accountFallback.ts");
const auth = await import("../../src/sse/services/auth.ts");
const geminiStore = await import("../../src/lib/quota/geminiRateLimitStore.ts");
const dailyLockout = await import("../../src/lib/quota/geminiDailyLockout.ts");
const { listGeminiDailyQuotaLockouts } = await import("../../src/lib/quota/providerQuotaState.ts");
const { observeGemini429Response } = await import("../../open-sse/services/geminiQuotaSelfHeal.ts");
const { findBlockingTimestamp } =
  await import("../../open-sse/services/geminiQuotaParityHelpers.ts");
const { countEmbeddingRequestUnits } = await import("../../open-sse/handlers/embeddings.ts");
const { createEmbeddingResponse } = await import("../../src/lib/embeddings/service.ts");
const { saveRequestUsage } = await import("../../src/lib/usage/usageHistory.ts");
const { getConnectionWindowUsageByModel } = await import("../../src/lib/usage/usageStats.ts");
const { getGeminiAiStudioUsage, resetGeminiAiStudioUsageCacheForTests } =
  await import("../../open-sse/services/usage/gemini-ai-studio.ts");
const aggregation = await import("../../src/shared/utils/geminiModelAggregation.ts");
const providerLimitUtils =
  await import("../../src/app/(dashboard)/dashboard/usage/components/ProviderLimits/utils.tsx");
const { default: GeminiModelQuotaCard } =
  await import("../../src/app/(dashboard)/dashboard/usage/components/ProviderLimits/GeminiModelQuotaCard.tsx");

const EMBED_MODEL = "gemini-embedding-2"; // rpm 100, rpd 1000, tpm 30000

type Conn = { id: string };

function createGeminiConnection(name: string, extra: Record<string, unknown> = {}) {
  return providersDb.createProviderConnection({
    provider: "gemini",
    authType: "apikey",
    name,
    apiKey: `AIza-${name}`,
    isActive: true,
    providerSpecificData: { tier: "free" },
    ...extra,
  }) as Promise<Conn>;
}

/** Google's real free-tier daily embedding 429 (QuotaFailure + short RetryInfo). */
function dailyEmbed429Body(): string {
  return JSON.stringify({
    error: {
      code: 429,
      message: "You exceeded your current quota, please check your plan and billing details.",
      status: "RESOURCE_EXHAUSTED",
      details: [
        {
          "@type": "type.googleapis.com/google.rpc.QuotaFailure",
          violations: [
            {
              quotaMetric: "generativelanguage.googleapis.com/embed_content_free_tier_requests",
              quotaId: "EmbedContentRequestsPerDayPerProjectPerModel-FreeTier",
              quotaDimensions: { location: "global", model: EMBED_MODEL },
              quotaValue: "1000",
            },
          ],
        },
        { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "30s" },
      ],
    },
  });
}

function readRpdRow(connectionId: string, modelKey = EMBED_MODEL) {
  return core
    .getDbInstance()
    .prepare(
      "SELECT tokens_used, token_limit, window_reset FROM provider_quota_state WHERE connection_id = ? AND model = ?"
    )
    .get(connectionId, `gemini:${modelKey}:rpd`) as
    { tokens_used: number; token_limit: number; window_reset: number } | undefined;
}

/** Simulate a process restart: wipe every in-memory counter and lockout, keep SQLite. */
function simulateRestart(): void {
  tracker.resetInMemoryCountersOnly();
  fallback.clearAllModelLockouts();
  dailyLockout.resetGeminiDailyLockoutRehydration();
  resetGeminiAiStudioUsageCacheForTests();
}

test.beforeEach(() => {
  tracker.setGeminiFreeTierEnforcementMode(null);
  tracker.setGeminiTpmEnforcementEnabled(null);
  tracker.resetCounters();
  fallback.clearAllModelLockouts();
  dailyLockout.resetGeminiDailyLockoutRehydration();
  resetGeminiAiStudioUsageCacheForTests();
  const db = core.getDbInstance();
  db.prepare("DELETE FROM provider_quota_state").run();
  db.prepare("DELETE FROM usage_history").run();
  db.prepare("DELETE FROM provider_connections").run();
  geminiStore.registerGeminiRateLimitPersistence();
});

test.after(() => {
  tracker.resetCounters();
  fallback.clearAllModelLockouts();
  core.resetDbInstance();
  if (originalDataDir === undefined) {
    delete process.env.DATA_DIR;
  } else {
    process.env.DATA_DIR = originalDataDir;
  }
  fs.rmSync(createdDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

// ── 1. Batched items are metered per item ────────────────────────────────────

test("#53-1a: countEmbeddingRequestUnits counts batch requests / input items, else 1", () => {
  assert.equal(countEmbeddingRequestUnits({ requests: [{}, {}, {}] }, "ignored"), 3);
  assert.equal(countEmbeddingRequestUnits({ input: ["a", "b"] }, ["a", "b", "c", "d"]), 4);
  assert.equal(countEmbeddingRequestUnits({ content: {} }, "single"), 1);
  assert.equal(countEmbeddingRequestUnits({ requests: [] }, []), 1);
});

test("#53-1b: a pre-dispatch reservation with N units consumes and releases N RPM/RPD slots", () => {
  const nowMs = Date.now();
  const opts = { connectionId: "conn-units", tier: "free", nowMs };
  const res = tracker.reserveGeminiPreDispatchLimit(EMBED_MODEL, opts, 40);
  assert.equal(res.allowed, true);
  assert.equal(tracker.getDailyRequestCount(EMBED_MODEL, "conn-units", nowMs), 40);
  assert.equal(tracker.getMinuteRequestCount(EMBED_MODEL, "conn-units", nowMs), 40);

  // 40 + 61 > rpm 100 → blocked; 40 + 60 fits exactly.
  const tooBig = tracker.checkGeminiPreDispatchLimit(EMBED_MODEL, opts, 61);
  assert.equal(tooBig.allowed, false);
  assert.equal(tooBig.errorCode, "GEMINI_RPM_EXHAUSTED");
  assert.equal(tracker.checkGeminiPreDispatchLimit(EMBED_MODEL, opts, 60).allowed, true);

  tracker.releaseGeminiQuotaReservation(res.reservation);
  assert.equal(tracker.getDailyRequestCount(EMBED_MODEL, "conn-units", nowMs), 0);
  assert.equal(tracker.getMinuteRequestCount(EMBED_MODEL, "conn-units", nowMs), 0);
});

test("#53-1c: a :batchEmbedContents call with N items meters N units in reservation, usage_history and dashboard", async () => {
  const conn = await createGeminiConnection("batch-key");
  const inputs = ["alpha", "beta", "gamma", "delta", "epsilon"];

  const originalFetch = globalThis.fetch;
  const urls: string[] = [];
  globalThis.fetch = async (input) => {
    urls.push(String(input));
    return new Response(
      JSON.stringify({
        embeddings: inputs.map((_, i) => ({ values: [i, i + 0.5] })),
        usageMetadata: { promptTokenCount: 25 },
      }),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  };
  try {
    const res = await createEmbeddingResponse({ model: `gemini/${EMBED_MODEL}`, input: inputs });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { data: unknown[] };
    assert.equal(body.data.length, inputs.length);
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.equal(urls.length, 1);
  assert.ok(urls[0].endsWith(":batchEmbedContents"), `expected batch transport, got ${urls[0]}`);

  const nowMs = Date.now();
  // Pre-dispatch reservation: 5 units, not 1.
  assert.equal(tracker.getDailyRequestCount(EMBED_MODEL, conn.id, nowMs), 5);
  assert.equal(tracker.getMinuteRequestCount(EMBED_MODEL, conn.id, nowMs), 5);
  assert.equal(readRpdRow(conn.id)?.tokens_used, 5, "persisted RPD row counts items");

  // Persisted usage accounting: one row carrying request_units = 5.
  const rows = core
    .getDbInstance()
    .prepare("SELECT request_units FROM usage_history WHERE connection_id = ?")
    .all(conn.id) as Array<{ request_units: number }>;
  assert.deepEqual(
    rows.map((r) => r.request_units),
    [5]
  );

  // Dashboard aggregation sums units.
  const windows = getConnectionWindowUsageByModel("gemini", conn.id, {
    minuteStartMs: nowMs - 60_000,
    dayStartMs: tracker.getPacificDayStartMs(nowMs),
    nowMs,
  });
  assert.equal(windows[0].rpdRequests, 5);
  assert.equal(windows[0].rpmRequests, 5);
  const usage = await getGeminiAiStudioUsage(conn.id, conn, { model: EMBED_MODEL, nowMs });
  assert.equal(usage.quotas?.rpd.used, 5);
  assert.equal(usage.quotas?.rpm.used, 5);

  // Cold restart seeds N units per usage_history row.
  core.getDbInstance().prepare("DELETE FROM provider_quota_state").run();
  simulateRestart();
  assert.equal(tracker.getDailyRequestCount(EMBED_MODEL, conn.id, Date.now()), 5);
});

test("#53-1d: legacy rows without request_units still count as one request", async () => {
  const conn = await createGeminiConnection("legacy-key");
  const nowMs = Date.now();
  await saveRequestUsage({
    provider: "gemini",
    model: EMBED_MODEL,
    connectionId: conn.id,
    tokens: { input: 10 },
    success: true,
    timestamp: new Date(nowMs - 5_000).toISOString(),
  });
  const windows = getConnectionWindowUsageByModel("gemini", conn.id, {
    minuteStartMs: nowMs - 60_000,
    dayStartMs: tracker.getPacificDayStartMs(nowMs),
    nowMs,
  });
  assert.equal(windows[0].rpdRequests, 1);
});

test("#53-1e: a blocked batch's RPM Retry-After waits until enough units expire for it to fit", () => {
  const t0 = Date.now();
  const opts = (nowMs: number) => ({ connectionId: "conn-batch-retry", tier: "free", nowMs });
  assert.equal(tracker.reserveGeminiPreDispatchLimit(EMBED_MODEL, opts(t0), 10).allowed, true);
  assert.equal(
    tracker.reserveGeminiPreDispatchLimit(EMBED_MODEL, opts(t0 + 30_000), 80).allowed,
    true
  );

  // 90 used + 32 > rpm 100: 22 units must expire, i.e. the t0+30s batch, not just t0.
  const blocked = tracker.checkGeminiPreDispatchLimit(EMBED_MODEL, opts(t0 + 40_000), 32);
  assert.equal(blocked.errorCode, "GEMINI_RPM_EXHAUSTED");
  assert.equal(blocked.retryAfterMs, 50_000);
  const retryAt = t0 + 40_000 + (blocked.retryAfterMs ?? 0) + 1;
  assert.equal(tracker.checkGeminiPreDispatchLimit(EMBED_MODEL, opts(retryAt), 32).allowed, true);

  assert.equal(findBlockingTimestamp([30, 10, 20], 2, 3), 20, "unsorted input is sorted first");
  assert.equal(findBlockingTimestamp([10, 20], 5, 3), 20, "oversize batch waits for empty window");
  assert.equal(findBlockingTimestamp([], 1, 3), undefined);
});

// ── 3. Upstream daily 429 saturates RPD, shows 0 left, survives restart ──────

test("#53-3: a confirmed upstream daily 429 saturates the canonical RPD row, shows 0 remaining and survives a restart", async () => {
  const conn = await createGeminiConnection("daily-key");
  const otherConn = await createGeminiConnection("other-key");

  const mark = await auth.markAccountUnavailable(
    conn.id,
    429,
    dailyEmbed429Body(),
    "gemini",
    "gemini-embedding-2-preview"
  );
  assert.equal(mark.shouldFallback, true);

  const row = readRpdRow(conn.id);
  assert.ok(row, "RPD row must be persisted under the canonical model key");
  assert.equal(row.token_limit, 1000);
  assert.ok(row.tokens_used >= row.token_limit, "RPD counter must be saturated");
  const nowMs = Date.now();
  assert.equal(
    row.window_reset,
    tracker.getNextPacificMidnightMs(nowMs),
    "saturation lasts until the next Pacific midnight"
  );
  assert.equal(readRpdRow(otherConn.id), undefined, "ungrouped accounts stay untouched");

  const usage = await getGeminiAiStudioUsage(conn.id, conn, { model: EMBED_MODEL, nowMs });
  assert.equal(usage.quotas?.rpd.remaining, 0, "Provider Limits must show 0 remaining");
  assert.equal(usage.quotas?.rpd.used, 1000);

  // Restart: in-memory lockouts and counters are gone, SQLite survives.
  simulateRestart();
  assert.equal(fallback.isModelLocked("gemini", conn.id, EMBED_MODEL), false);
  dailyLockout.rehydrateGeminiDailyLockouts("gemini", [{ id: conn.id }, { id: otherConn.id }]);
  assert.equal(fallback.isModelLocked("gemini", conn.id, EMBED_MODEL), true, "lockout rehydrated");
  assert.equal(fallback.isModelLocked("gemini", conn.id, "gemini-embedding-2-preview"), true);
  assert.equal(fallback.isModelLocked("gemini", otherConn.id, EMBED_MODEL), false);
  const lock = fallback.getModelLockoutInfo("gemini", conn.id, EMBED_MODEL);
  assert.ok(lock && lock.remainingMs > 0 && lock.remainingMs <= 25 * 60 * 60 * 1000);

  const check = tracker.checkGeminiPreDispatchLimit(EMBED_MODEL, {
    connectionId: conn.id,
    tier: "free",
  });
  assert.equal(check.allowed, false, "pre-dispatch blocks after restart");
  assert.equal(check.errorCode, "GEMINI_RPD_EXHAUSTED");

  const afterRestart = await getGeminiAiStudioUsage(conn.id, conn, { model: EMBED_MODEL, nowMs });
  assert.equal(afterRestart.quotas?.rpd.remaining, 0);
});

test("#53-3b: a locally inferred (metric-less) 429 does not saturate or persist anything", async () => {
  const conn = await createGeminiConnection("metricless-key");
  const siblingIds = dailyLockout.persistGeminiDailyQuotaLockout({
    provider: "gemini",
    connectionId: conn.id,
    model: EMBED_MODEL,
    connections: [{ id: conn.id, isActive: true }],
    fallbackResult: { dailyQuotaExhausted: true, usedUpstreamRetryHint: false },
  });
  assert.deepEqual(siblingIds, []);
  assert.equal(readRpdRow(conn.id), undefined);
  assert.deepEqual(listGeminiDailyQuotaLockouts([conn.id]), []);
});

test("#53-3c: reaching the local RPD cap without an upstream 429 never arms a post-restart lockout", async () => {
  const conn = await createGeminiConnection("local-cap-key");
  const nowMs = Date.now();
  const freeOpts = { connectionId: conn.id, tier: "free" };
  tracker.incrementDailyRequestCount(EMBED_MODEL, conn.id, nowMs, freeOpts, 1000);
  const row = readRpdRow(conn.id);
  assert.ok(row && row.token_limit === 1000 && row.tokens_used >= 1000, "counter row at cap");

  simulateRestart();
  dailyLockout.rehydrateGeminiDailyLockouts("gemini", [conn]);
  assert.equal(fallback.isModelLocked("gemini", conn.id, EMBED_MODEL), false);

  // The operator raises the cap: routing admits and Provider Limits shows the new headroom.
  const raised = { ...conn, provider: "gemini", rateLimitOverrides: { rpd: 2000 } };
  const check = tracker.checkGeminiPreDispatchLimit(EMBED_MODEL, {
    ...freeOpts,
    rateLimitOverrides: raised.rateLimitOverrides,
    nowMs,
  });
  assert.equal(check.allowed, true);
  const usage = await getGeminiAiStudioUsage(conn.id, raised, { model: EMBED_MODEL, nowMs });
  assert.equal(usage.quotas?.rpd.total, 2000);
  assert.equal(usage.quotas?.rpd.remaining, 2000, "no upstream 429 -> nothing clamped");
});

test("#53-3d: a confirmed daily 429 survives restart for siblings with no local RPD cap", async () => {
  const project = "gcp-project-uncapped";
  const failing = await createGeminiConnection("uncapped-failing", { projectId: project });
  const paid = await createGeminiConnection("uncapped-paid", {
    providerSpecificData: { tier: "paid", projectId: project },
  });
  const optedOut = await createGeminiConnection("uncapped-optout", {
    providerSpecificData: { tier: "free", projectId: project, rateLimitOptOut: true },
  });

  await auth.markAccountUnavailable(failing.id, 429, dailyEmbed429Body(), "gemini", EMBED_MODEL);
  for (const sibling of [paid, optedOut]) {
    assert.equal(fallback.isModelLocked("gemini", sibling.id, EMBED_MODEL), true);
    assert.equal(readRpdRow(sibling.id), undefined, "no positive local RPD cap to saturate");
  }

  simulateRestart();
  dailyLockout.rehydrateGeminiDailyLockouts("gemini", [failing, paid, optedOut]);
  for (const conn of [failing, paid, optedOut]) {
    assert.equal(fallback.isModelLocked("gemini", conn.id, EMBED_MODEL), true, conn.id);
    const lock = fallback.getModelLockoutInfo("gemini", conn.id, EMBED_MODEL);
    assert.equal(lock?.reason, "quota_exhausted");
  }

  const full = await providersDb.getProviderConnectionById(optedOut.id);
  const usage = await getGeminiAiStudioUsage(optedOut.id, full as Record<string, unknown>, {
    model: EMBED_MODEL,
  });
  assert.equal(usage.quotas?.rpd.remaining, 0, "Provider Limits shows the upstream lockout");
});

// ── 2. Project-pool co-lockout ───────────────────────────────────────────────

test("#53-2: a daily 429 co-locks and saturates gemini connections sharing a GCP project", async () => {
  const a1 = await createGeminiConnection("proj-a-1", { projectId: "gcp-project-a" });
  const a2 = await createGeminiConnection("proj-a-2", {
    providerSpecificData: { tier: "free", projectId: "gcp-project-a" },
  });
  const b1 = await createGeminiConnection("proj-b-1", { projectId: "gcp-project-b" });
  const loose = await createGeminiConnection("no-project");

  await auth.markAccountUnavailable(a1.id, 429, dailyEmbed429Body(), "gemini", EMBED_MODEL);

  assert.equal(fallback.isModelLocked("gemini", a1.id, EMBED_MODEL), true);
  assert.equal(fallback.isModelLocked("gemini", a2.id, EMBED_MODEL), true, "sibling co-locked");
  assert.equal(fallback.isModelLocked("gemini", b1.id, EMBED_MODEL), false);
  assert.equal(fallback.isModelLocked("gemini", loose.id, EMBED_MODEL), false);
  const siblingLock = fallback.getModelLockoutInfo("gemini", a2.id, EMBED_MODEL);
  assert.equal(siblingLock?.reason, "quota_exhausted");

  assert.ok((readRpdRow(a2.id)?.tokens_used ?? 0) >= 1000, "sibling RPD saturated");
  assert.equal(readRpdRow(b1.id), undefined);
  assert.equal(readRpdRow(loose.id), undefined);

  // Sibling saturation survives a restart too.
  simulateRestart();
  dailyLockout.rehydrateGeminiDailyLockouts("gemini", [a1, a2, b1, loose]);
  assert.equal(fallback.isModelLocked("gemini", a2.id, EMBED_MODEL), true);
  assert.equal(fallback.isModelLocked("gemini", b1.id, EMBED_MODEL), false);
});

test("#53-2b: project siblings exclude inactive connections and other projects", () => {
  const connections = [
    { id: "x1", isActive: true, projectId: "p1" },
    { id: "x2", isActive: true, providerSpecificData: { projectId: "p1" } },
    { id: "x3", isActive: false, projectId: "p1" },
    { id: "x4", isActive: true, projectId: "p2" },
    { id: "x5", isActive: true },
  ];
  assert.deepEqual(
    dailyLockout.findGeminiProjectSiblings(connections, "x1").map((c) => c.id),
    ["x2"]
  );
  assert.deepEqual(dailyLockout.findGeminiProjectSiblings(connections, "x5"), []);
});

// ── 4. Aggregated card surfaces exhausted accounts ───────────────────────────

test("#53-4: aggregated card exposes per-account exhausted state while the pool is green", async () => {
  const nowMs = Date.now();
  const conns = await Promise.all([
    createGeminiConnection("agg-dead"),
    createGeminiConnection("agg-ok-1"),
    createGeminiConnection("agg-ok-2"),
  ]);
  const [dead] = conns;
  // Saturate only the dead account via a confirmed daily 429.
  await auth.markAccountUnavailable(dead.id, 429, dailyEmbed429Body(), "gemini", EMBED_MODEL);

  const quotaData: Record<string, unknown> = {};
  const fullConns: Array<Record<string, unknown>> = [];
  for (const conn of conns) {
    const full = (await providersDb.getProviderConnectionById(conn.id)) as Record<string, unknown>;
    fullConns.push(full);
    quotaData[conn.id] = await getGeminiAiStudioUsage(conn.id, full, { model: EMBED_MODEL, nowMs });
  }

  const [card] = aggregation.aggregateGeminiModelCards(fullConns, quotaData, { nowMs });
  assert.equal(card.model, EMBED_MODEL);
  assert.equal(card.exhaustedAccounts, 1);
  assert.equal(card.windowsByKey.rpd.exhaustedAccountCount, 1);
  assert.equal(card.windowsByKey.rpm.exhaustedAccountCount, 0);
  assert.ok(card.windowsByKey.rpd.remainingPercentage > 50, "pool aggregate stays > 50%");
  assert.equal(providerLimitUtils.worstStatus(card.windows), "ok");
  assert.equal(card.accounts.find((a) => a.connectionId === dead.id)?.exhausted, true);

  const html = renderToStaticMarkup(
    React.createElement(GeminiModelQuotaCard, {
      card,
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
  assert.ok(html.includes("border-left:3px solid #ef4444"), "red card edge");
  assert.ok(html.includes("1 exhausted"), "header exhausted badge");
  assert.ok(html.includes(`gemini-window-exhausted-${EMBED_MODEL}-rpd`), "RPD row badge");
  assert.ok(html.includes("1/3 exhausted"));
  assert.ok(html.includes("Exhausted"), "drill-down badge");
});

test("#53-4b: a healthy pool keeps the status-colored edge and no exhausted badges", () => {
  const window = (used: number, total: number) => ({ used, total, resetAt: null });
  const rpd = aggregation.aggregateGeminiWindow("rpd", EMBED_MODEL, [
    window(10, 1000),
    window(999, 1000),
  ]);
  assert.equal(rpd.exhaustedAccountCount, 0);
  const dead = aggregation.aggregateGeminiWindow("rpd", EMBED_MODEL, [
    window(1000, 1000),
    window(0, 1000),
  ]);
  assert.equal(dead.exhaustedAccountCount, 1);
  assert.equal(dead.exhausted, false);
});

// ── 5. Dashboard denominators follow enforcement ─────────────────────────────

test("#53-5: dashboard denominators match getEffectiveModelLimits (rateLimitOverrides)", async () => {
  const nowMs = Date.now();
  const overridden = {
    id: "conn-override",
    provider: "gemini",
    rateLimitOverrides: { tpm: 250_000, rpd: 1500 },
    providerSpecificData: { tier: "free" },
  };
  const usage = await getGeminiAiStudioUsage(overridden.id, overridden, {
    model: EMBED_MODEL,
    nowMs,
  });
  const enforced = tracker.getEffectiveModelLimits(EMBED_MODEL, {
    connectionId: overridden.id,
    rateLimitOverrides: overridden.rateLimitOverrides,
    credentials: overridden,
    nowMs,
  });
  assert.equal(enforced.tpm, 250_000);
  assert.equal(usage.quotas?.tpm.total, enforced.tpm, "TPM denominator matches enforcement");
  assert.equal(usage.quotas?.rpd.total, enforced.rpd);
  assert.equal(usage.quotas?.rpm.total, enforced.rpm);

  const plain = await getGeminiAiStudioUsage(
    "conn-plain",
    { id: "conn-plain", provider: "gemini" },
    { model: EMBED_MODEL, nowMs }
  );
  assert.equal(plain.quotas?.tpm.total, 30_000, "no override -> static free-tier TPM");

  const paid = await getGeminiAiStudioUsage(
    "conn-paid",
    { id: "conn-paid", provider: "gemini", providerSpecificData: { tier: "paid" } },
    { model: EMBED_MODEL, nowMs }
  );
  assert.equal(paid.quotas?.rpd.total, 1000, "no enforced limit -> static fallback display");
});

test("#53-5b: alias-specific observed 429 limits reach Provider Limits denominators", async () => {
  const nowMs = Date.now();
  const alias = "gemini-embedding-2-preview";
  const conn = {
    id: "conn-alias-limit",
    provider: "gemini",
    providerSpecificData: { tier: "free" },
  };
  // A QuotaFailure without a model dimension is cached under the requested alias.
  const body = JSON.parse(dailyEmbed429Body());
  const violation = body.error.details[0].violations[0];
  delete violation.quotaDimensions;
  violation.quotaValue = "500";
  observeGemini429Response(alias, JSON.stringify(body), conn.id, nowMs);

  const limitOpts = { connectionId: conn.id, credentials: conn, nowMs };
  assert.equal(tracker.getEffectiveModelLimits(alias, limitOpts).rpd, 500, "enforced on alias");
  assert.equal(tracker.getEffectiveModelLimits(EMBED_MODEL, limitOpts).rpd, 1000);

  const explicit = await getGeminiAiStudioUsage(conn.id, conn, { model: alias, nowMs });
  assert.equal(explicit.model, EMBED_MODEL, "card stays grouped under the canonical model");
  assert.equal(explicit.quotas?.rpd.total, 500);

  // Default card: the alias is the most recently used identity of the canonical bucket.
  await saveRequestUsage({
    provider: "gemini",
    model: alias,
    connectionId: conn.id,
    tokens: { input: 5 },
    success: true,
    timestamp: new Date(nowMs - 5_000).toISOString(),
  });
  const byDefault = await getGeminiAiStudioUsage(conn.id, conn, { nowMs });
  assert.equal(byDefault.model, EMBED_MODEL);
  assert.equal(byDefault.quotas?.rpd.total, 500);
  assert.equal(byDefault.quotas?.rpd.used, 1);
});

// ── 6. Preview alias lockout key ─────────────────────────────────────────────

test("#53-6: gemini lockouts canonicalize -preview aliases via resolveCanonicalModelKey", () => {
  fallback.recordModelLockoutFailure(
    "gemini",
    "conn-alias",
    EMBED_MODEL,
    "quota_exhausted",
    429,
    0,
    null,
    { exactCooldownMs: 60_000 }
  );
  assert.equal(fallback.isModelLocked("gemini", "conn-alias", "gemini-embedding-2-preview"), true);
  assert.equal(fallback.isModelLocked("gemini", "conn-alias", "gemini/gemini-embedding-2"), true);
  assert.equal(fallback.isModelLocked("gemini", "conn-alias", "gemini-embedding-001"), false);

  fallback.lockModel(
    "gemini",
    "conn-alias-2",
    "gemini-embedding-2-preview",
    "rate_limited",
    60_000
  );
  assert.equal(fallback.isModelLocked("gemini", "conn-alias-2", EMBED_MODEL), true);
  const keys = fallback.getAllModelLockouts().filter((l) => l.connectionId === "conn-alias-2");
  assert.deepEqual(
    keys.map((l) => l.model),
    [EMBED_MODEL],
    "one canonical lock key, no -preview split"
  );

  // Non-gemini providers keep raw model keys.
  fallback.lockModel("openrouter", "conn-or", "gemini-embedding-2-preview", "rate_limited", 60_000);
  assert.equal(fallback.isModelLocked("openrouter", "conn-or", EMBED_MODEL), false);
});
