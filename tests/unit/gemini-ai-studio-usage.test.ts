import test from "node:test";
import assert from "node:assert/strict";
import fs, { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.APP_LOG_TO_FILE ||= "false";
const originalDataDir = process.env.DATA_DIR;
const createdDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-gemini-ai-studio-usage-"));
process.env.DATA_DIR = createdDataDir;

const core = await import("../../src/lib/db/core.ts");
core.resetDbInstance();

const { saveRequestUsage } = await import("../../src/lib/usage/usageHistory.ts");
const geminiUsage = await import("../../open-sse/services/usage/gemini-ai-studio.ts");
const usage = await import("../../open-sse/services/usage.ts");
const { USAGE_FETCHER_PROVIDERS: FETCHER_PROVIDERS } =
  await import("../../open-sse/services/usage/fetcherProviders.ts");
const providerLimits = await import("../../src/lib/usage/providerLimits.ts");
const providerLimitsCache = await import("../../src/lib/usage/providerLimitsCache.ts");
const providerLimitsDb = await import("../../src/lib/db/providerLimits.ts");
const providersDb = await import("../../src/lib/db/providers.ts");
const quotaSnapshotsDb = await import("../../src/lib/db/quotaSnapshots.ts");
const { USAGE_SUPPORTED_PROVIDERS } = await import("../../src/shared/constants/providers.ts");
const informational = await import("../../src/shared/utils/informationalQuotaSources.ts");
const sat = await import("../../src/lib/quota/saturationSignals.ts");
const quotaCache = await import("../../src/domain/quotaCache.ts");
const providerLimitUtils =
  await import("../../src/app/(dashboard)/dashboard/usage/components/ProviderLimits/utils.tsx");

const {
  DEFAULT_GEMINI_AI_STUDIO_MODEL,
  GEMINI_AI_STUDIO_QUOTA_SOURCE,
  getGeminiAiStudioUsage,
  normalizeGeminiAiStudioModelId,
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

function clearUsageHistory(): void {
  const db = core.getDbInstance();
  db.prepare("DELETE FROM usage_history").run();
}

async function recordUsage(entry: {
  provider?: string;
  connectionId: string;
  model: string;
  timestamp: string;
  tokens?: {
    input?: number;
    output?: number;
    cacheRead?: number;
    cacheCreation?: number;
    reasoning?: number;
  };
}): Promise<void> {
  await saveRequestUsage({
    provider: entry.provider ?? "gemini",
    connectionId: entry.connectionId,
    model: entry.model,
    timestamp: entry.timestamp,
    tokens: {
      input: entry.tokens?.input ?? 0,
      output: entry.tokens?.output ?? 0,
      cacheRead: entry.tokens?.cacheRead ?? 0,
      cacheCreation: entry.tokens?.cacheCreation ?? 0,
      reasoning: entry.tokens?.reasoning ?? 0,
    },
    success: true,
  });
}

test.beforeEach(() => {
  resetGeminiAiStudioUsageCacheForTests();
  clearUsageHistory();
  quotaCache.__clearForTests();
  sat._clearSaturationCache();
  sat.__setGenericUsageFetcherForTests(null);
});

test.after(() => {
  resetGeminiAiStudioUsageCacheForTests();
  sat._clearSaturationCache();
  sat.__setGenericUsageFetcherForTests(null);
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

// ── Per-(connectionId, model) isolation & prefix/suffix normalization ────────

test("isolates counters per (connectionId, model) across connections, models, and providers", async () => {
  const nowMs = Date.parse("2026-11-25T14:22:35.000Z");

  // Target connection + model using multiple spelling variants
  await recordUsage({
    connectionId: "conn-a",
    model: "gemini-3.5-flash-lite",
    timestamp: new Date(nowMs - 40_000).toISOString(),
    tokens: { input: 1_000, output: 200 },
  });
  await recordUsage({
    connectionId: "conn-a",
    model: "gemini/gemini-3.5-flash-lite",
    timestamp: new Date(nowMs - 30_000).toISOString(),
    tokens: { input: 500, output: 100, cacheRead: 400, cacheCreation: 50, reasoning: 80 },
  });
  await recordUsage({
    connectionId: "conn-a",
    model: "models/gemini-3.5-flash-lite",
    timestamp: new Date(nowMs - 20_000).toISOString(),
    tokens: { input: 300, output: 100 },
  });
  await recordUsage({
    connectionId: "conn-a",
    model: "gemini/models/gemini-3.5-flash-lite-preview",
    timestamp: new Date(nowMs - 10_000).toISOString(),
    tokens: { input: 200, output: 50 },
  });

  // Same connection, DIFFERENT model (must not collide, including gemini-2.5-flash-lite)
  await recordUsage({
    connectionId: "conn-a",
    model: "gemini-2.5-flash-lite",
    timestamp: new Date(nowMs - 5_000).toISOString(),
    tokens: { input: 9_000, output: 1_000 },
  });
  await recordUsage({
    connectionId: "conn-a",
    model: "gemma-4-26b-a4b-it",
    timestamp: new Date(nowMs - 4_000).toISOString(),
    tokens: { input: 4_000, output: 500 },
  });

  // DIFFERENT connection, same model (must not collide)
  await recordUsage({
    connectionId: "conn-b",
    model: "gemini-3.5-flash-lite",
    timestamp: new Date(nowMs - 3_000).toISOString(),
    tokens: { input: 50_000, output: 5_000 },
  });

  // DIFFERENT provider, same connectionId & model (must not collide)
  await recordUsage({
    provider: "vertex",
    connectionId: "conn-a",
    model: "gemini-3.5-flash-lite",
    timestamp: new Date(nowMs - 2_000).toISOString(),
    tokens: { input: 70_000, output: 7_000 },
  });

  const liveFlashLite = LIVE_RATE_LIMITS["gemini-3.5-flash-lite"];
  const resA = await getGeminiAiStudioUsage(
    "conn-a",
    { id: "conn-a", provider: "gemini" },
    { model: "gemini/gemini-3.5-flash-lite-latest", nowMs }
  );

  assert.equal(geminiUsage.GEMINI_AI_STUDIO_PLAN, "Free Tier");
  assert.equal(resA.plan, "Free Tier");
  assert.equal(resA.model, "gemini-3.5-flash-lite");
  assert.ok(resA.quotas);
  assert.equal(resA.quotas.rpm.used, 4);
  assert.equal(resA.quotas.rpm.total, liveFlashLite.rpm);
  assert.equal(resA.quotas.rpm.remaining, liveFlashLite.rpm - 4);
  // Prompt tokens only: 1000 + 500 + 300 + 200 = 2000 (cache/output/reasoning not added)
  assert.equal(resA.quotas.tpm.used, 2_000);
  assert.equal(resA.quotas.tpm.total, liveFlashLite.tpm);
  assert.equal(resA.quotas.rpd.used, 4);
  assert.equal(resA.quotas.rpd.total, liveFlashLite.rpd);

  // Earliest contributing sample is nowMs - 40_000 -> expires at nowMs + 20_000
  const expectedRollingResetAt = new Date(nowMs - 40_000 + 60_000).toISOString();
  assert.equal(resA.quotas.rpm.resetAt, expectedRollingResetAt);
  assert.equal(resA.quotas.tpm.resetAt, expectedRollingResetAt);

  // Verify conn-b is isolated to its own 1 request / 50,000 prompt tokens
  const resB = await getGeminiAiStudioUsage(
    "conn-b",
    { id: "conn-b", provider: "gemini" },
    { model: "gemini-3.5-flash-lite", nowMs }
  );
  assert.ok(resB.quotas);
  assert.equal(resB.quotas.rpm.used, 1);
  assert.equal(resB.quotas.tpm.used, 50_000);
  assert.equal(resB.quotas.rpd.used, 1);

  // Verify gemma-4-26b-a4b-it on conn-a has its own independent counter (prompt tokens only: 4,000)
  const resGemma = await getGeminiAiStudioUsage(
    "conn-a",
    { id: "conn-a", provider: "gemini" },
    { model: "models/gemma-4-26b-a4b-it", nowMs }
  );
  const liveGemma = LIVE_RATE_LIMITS["gemma-4-26b-a4b-it"];
  assert.ok(resGemma.quotas);
  assert.equal(resGemma.quotas.rpm.used, 1);
  assert.equal(resGemma.quotas.rpm.total, liveGemma.rpm);
  assert.equal(resGemma.quotas.tpm.used, 4_000);
  assert.equal(resGemma.quotas.tpm.total, liveGemma.tpm);
  assert.equal(resGemma.quotas.rpd.used, 1);
  assert.equal(resGemma.quotas.rpd.total, liveGemma.rpd);
});

// ── Prompt-only TPM accounting (no cache/reasoning double-counting or output) ─

test("computes Gemini TPM from prompt tokens only without double-counting cache/reasoning or adding output", async () => {
  const nowMs = Date.parse("2026-11-25T11:00:30.000Z");

  // 10,000 prompt tokens (of which 8,000 were cache reads + 1,000 cache creation)
  // plus 2,000 output tokens (of which 1,000 were reasoning/thinking tokens).
  // Google AI Studio TPM counts prompt tokens only -> 10,000 (NOT 22,000).
  await recordUsage({
    connectionId: "conn-tpm",
    model: "gemini-2.5-flash",
    timestamp: new Date(nowMs - 15_000).toISOString(),
    tokens: {
      input: 10_000,
      output: 2_000,
      cacheRead: 8_000,
      cacheCreation: 1_000,
      reasoning: 1_000,
    },
  });

  // Output-only / reasoning-only row with 0 input tokens must contribute 0 to TPM
  await recordUsage({
    connectionId: "conn-tpm",
    model: "gemini-2.5-flash",
    timestamp: new Date(nowMs - 5_000).toISOString(),
    tokens: {
      input: 0,
      output: 3_500,
      cacheRead: 0,
      cacheCreation: 0,
      reasoning: 2_500,
    },
  });

  const result = await getGeminiAiStudioUsage(
    "conn-tpm",
    { id: "conn-tpm", provider: "gemini" },
    { model: "gemini-2.5-flash", nowMs }
  );

  assert.ok(result.quotas);
  assert.equal(result.quotas.rpm.used, 2);
  assert.equal(result.quotas.tpm.used, 10_000, "TPM must count tokens_input only");
  assert.equal(result.quotas.rpd.used, 2);
});

// ── Window boundaries (60s rolling RPM/TPM & Pacific-day RPD) + sample-expiry resetAt

test("enforces 60s rolling RPM/TPM boundaries, Pacific-day RPD boundaries, and sample-expiry resetAt", async () => {
  const nowMs = Date.parse("2026-11-25T10:15:42.500Z"); // 02:15:42.500 PST
  const expectedDayResetAt = "2026-11-26T08:00:00.000Z";

  // 1. Yesterday Pacific (23:59:59.999 PST, even though same UTC date) — excluded from RPM, TPM, AND RPD
  await recordUsage({
    connectionId: "conn-win",
    model: "gemini-2.5-flash",
    timestamp: "2026-11-25T07:59:59.999Z",
    tokens: { input: 50_000 },
  });

  // 2. Exactly at Pacific midnight today (00:00:00.000 PST) — included in RPD, excluded from RPM/TPM
  await recordUsage({
    connectionId: "conn-win",
    model: "gemini-2.5-flash",
    timestamp: "2026-11-25T08:00:00.000Z",
    tokens: { input: 20_000 },
  });

  // 3. 60,001 ms ago — expired from 60s rolling RPM/TPM, still included in RPD
  await recordUsage({
    connectionId: "conn-win",
    model: "gemini-2.5-flash",
    timestamp: new Date(nowMs - 60_001).toISOString(),
    tokens: { input: 10_000 },
  });

  // 4. Exactly 60,000 ms ago — INCLUDED in 60s rolling RPM/TPM and RPD (earliest in window)
  const oldestInWindowMs = nowMs - 60_000;
  await recordUsage({
    connectionId: "conn-win",
    model: "gemini-2.5-flash",
    timestamp: new Date(oldestInWindowMs).toISOString(),
    tokens: { input: 1_500, output: 500 },
  });

  // 5. 5 seconds ago — INCLUDED in RPM/TPM and RPD (prompt tokens only: 1,000)
  await recordUsage({
    connectionId: "conn-win",
    model: "gemini-2.5-flash",
    timestamp: new Date(nowMs - 5_000).toISOString(),
    tokens: {
      input: 1_000,
      output: 400,
      cacheRead: 300,
      cacheCreation: 200,
      reasoning: 100,
    },
  });

  const liveFlash = LIVE_RATE_LIMITS["gemini-2.5-flash"];
  const result = await getGeminiAiStudioUsage(
    "conn-win",
    { id: "conn-win", provider: "gemini" },
    { model: "gemini-2.5-flash", nowMs }
  );

  const expectedRollingResetAt = new Date(oldestInWindowMs + 60_000).toISOString();

  assert.ok(result.quotas);
  assert.equal(result.quotas.rpm.used, 2);
  assert.equal(result.quotas.rpm.total, liveFlash.rpm);
  assert.equal(result.quotas.rpm.resetAt, expectedRollingResetAt);

  assert.equal(result.quotas.tpm.used, 2_500);
  assert.equal(result.quotas.tpm.total, liveFlash.tpm);
  assert.equal(result.quotas.tpm.resetAt, expectedRollingResetAt);

  assert.equal(result.quotas.rpd.used, 4);
  assert.equal(result.quotas.rpd.total, liveFlash.rpd);
  assert.equal(result.quotas.rpd.resetAt, expectedDayResetAt);
});

test("derives cross-minute-boundary rolling resetAt from sample expiry so parseQuotaData preserves active usage", async (t) => {
  // Sample logged at 12:00:55Z, queried at 12:01:01Z (across a wall-clock minute boundary).
  const sampleMs = Date.parse("2026-11-25T12:00:55.000Z");
  const queryMs = Date.parse("2026-11-25T12:01:01.000Z");
  const expectedExpiryIso = "2026-11-25T12:01:55.000Z";

  await recordUsage({
    connectionId: "conn-cross-min",
    model: "gemini-2.5-flash",
    timestamp: new Date(sampleMs).toISOString(),
    tokens: { input: 2_500, output: 500 },
  });

  const payload = await getGeminiAiStudioUsage(
    "conn-cross-min",
    { id: "conn-cross-min", provider: "gemini" },
    { model: "gemini-2.5-flash", nowMs: queryMs }
  );

  assert.ok(payload.quotas);
  assert.equal(payload.quotas.rpm.used, 1);
  assert.equal(payload.quotas.rpm.resetAt, expectedExpiryIso);
  assert.equal(payload.quotas.tpm.used, 2_500);
  assert.equal(payload.quotas.tpm.resetAt, expectedExpiryIso);

  // Verify parseQuotaData at 12:01:01Z does NOT falsely zero out usage as staleAfterReset
  t.mock.method(Date, "now", () => queryMs);
  const parsed = providerLimitUtils.parseQuotaData("gemini", payload);
  assert.equal(parsed.length, 3);
  const rpm = parsed.find((q: { name: string }) => q.name === "rpm");
  const tpm = parsed.find((q: { name: string }) => q.name === "tpm");
  assert.ok(rpm && tpm);
  assert.equal(rpm.staleAfterReset, false);
  assert.equal(rpm.used, 1);
  assert.equal(rpm.resetAt, expectedExpiryIso);
  assert.equal(tpm.staleAfterReset, false);
  assert.equal(tpm.used, 2_500);
  assert.equal(tpm.resetAt, expectedExpiryIso);
});

test("sets rolling 60s resetAt to null when no active samples exist in the rolling window", async () => {
  const nowMs = Date.parse("2026-11-25T12:10:00.000Z");

  // Only an older same-day sample (outside the 60s rolling window)
  await recordUsage({
    connectionId: "conn-idle-min",
    model: "gemini-3.5-flash-lite",
    timestamp: "2026-11-25T09:00:00.000Z",
    tokens: { input: 1_000 },
  });

  const payload = await getGeminiAiStudioUsage(
    "conn-idle-min",
    { id: "conn-idle-min", provider: "gemini" },
    { model: "gemini-3.5-flash-lite", nowMs }
  );

  assert.ok(payload.quotas);
  assert.equal(payload.quotas.rpm.used, 0);
  assert.equal(payload.quotas.rpm.resetAt, null);
  assert.equal(payload.quotas.tpm.used, 0);
  assert.equal(payload.quotas.tpm.resetAt, null);
  assert.equal(payload.quotas.rpd.used, 1);
  assert.equal(payload.quotas.rpd.resetAt, "2026-11-26T08:00:00.000Z");
});

test("handles Pacific midnight rollover and DST regimes (PST, PDT, and spring-forward)", async () => {
  const m = "gemini-3.5-flash-lite";
  const rec = (connectionId: string, timestamp: string, input = 100, output = 0) =>
    recordUsage({ connectionId, model: m, timestamp, tokens: { input, output } });
  const get = (id: string, iso: string) =>
    getGeminiAiStudioUsage(id, { id, provider: "gemini" }, { model: m, nowMs: Date.parse(iso) });

  // 1. PST rollover where 60s window spans previous Pacific day + 08:30Z check (Nov 2, 2026, UTC-8)
  await rec("conn-pst-roll", "2026-11-02T07:59:45.000Z", 600, 400);
  await rec("conn-pst-roll", "2026-11-02T08:00:15.000Z", 300, 200);
  const pstRoll = await get("conn-pst-roll", "2026-11-02T08:00:25.000Z");
  assert.equal(pstRoll.quotas?.rpm.used, 2);
  assert.equal(pstRoll.quotas?.tpm.used, 900);
  assert.equal(pstRoll.quotas?.rpd.used, 1);
  assert.equal(pstRoll.quotas?.rpm.resetAt, "2026-11-02T08:00:45.000Z");
  assert.equal(pstRoll.quotas?.tpm.resetAt, "2026-11-02T08:00:45.000Z");
  assert.equal(pstRoll.quotas?.rpd.resetAt, "2026-11-03T08:00:00.000Z");
  const pstMid = await get("conn-pst-roll", "2026-11-02T08:30:00.000Z");
  assert.equal(pstMid.quotas?.rpd.used, 1);
  assert.equal(pstMid.quotas?.rpd.resetAt, "2026-11-03T08:00:00.000Z");

  // 2. PDT (June 15, UTC-7) & spring-forward (Mar 8 -> Mar 9, 23h day)
  for (const [id, prevIso, currIso, queryIso, expectedReset] of [
    [
      "conn-pdt",
      "2026-06-15T06:59:59.999Z",
      "2026-06-15T07:00:00.000Z",
      "2026-06-15T07:30:00.000Z",
      "2026-06-16T07:00:00.000Z",
    ],
    [
      "conn-mar8",
      "2026-03-08T07:59:59.999Z",
      "2026-03-08T08:00:00.000Z",
      "2026-03-08T12:00:00.000Z",
      "2026-03-09T07:00:00.000Z",
    ],
    [
      "conn-mar9",
      "2026-03-09T06:59:59.999Z",
      "2026-03-09T07:00:00.000Z",
      "2026-03-09T07:30:00.000Z",
      "2026-03-10T07:00:00.000Z",
    ],
  ]) {
    await rec(id, prevIso);
    await rec(id, currIso);
    const res = await get(id, queryIso);
    assert.equal(res.quotas?.rpd.used, 1, `${id}: excludes pre-PT-midnight sample`);
    assert.equal(res.quotas?.rpd.resetAt, expectedReset, `${id}: PT midnight resetAt`);
  }
});

// ── Live geminiRateLimits.json totals + quota metadata contract ──────────────

test("pulls totals dynamically from geminiRateLimits.json and sets fractionReported, quotaSource, model, and displayName", async () => {
  const nowMs = Date.parse("2026-11-25T15:00:10.000Z");
  const modelsToCheck = [
    "gemini-3.5-flash-lite",
    "gemini-3.1-flash-lite",
    "gemma-4-26b-a4b-it",
    "gemma-4-31b-it",
    "gemini-embedding-001",
    "gemini-embedding-2",
    "gemini-2.5-flash",
  ];

  for (const modelId of modelsToCheck) {
    const expected = LIVE_RATE_LIMITS[modelId];
    assert.ok(expected, `expected ${modelId} in geminiRateLimits.json`);

    const result = await getGeminiAiStudioUsage(
      `conn-${modelId}`,
      { id: `conn-${modelId}`, provider: "gemini" },
      { model: modelId, nowMs }
    );

    assert.equal(result.plan, "Free Tier");
    assert.equal(result.model, modelId);
    assert.ok(result.quotas, `expected quotas for ${modelId}`);
    assert.deepEqual(Object.keys(result.quotas), ["rpm", "tpm", "rpd"]);

    assert.equal(result.quotas.rpm.total, expected.rpm, `${modelId} rpm total`);
    assert.equal(result.quotas.tpm.total, expected.tpm, `${modelId} tpm total`);
    assert.equal(result.quotas.rpd.total, expected.rpd, `${modelId} rpd total`);

    assert.equal(result.quotas.rpm.displayName, "RPM");
    assert.equal(result.quotas.tpm.displayName, "TPM");
    assert.equal(result.quotas.rpd.displayName, "RPD");

    for (const key of ["rpm", "tpm", "rpd"] as const) {
      const q = result.quotas[key];
      assert.equal(q.fractionReported, true, `${modelId}.${key}.fractionReported`);
      assert.equal(q.quotaSource, GEMINI_AI_STUDIO_QUOTA_SOURCE, `${modelId}.${key}.quotaSource`);
      assert.equal(q.model, modelId, `${modelId}.${key}.model`);
      assert.equal(q.unlimited, false);
      assert.equal(q.remainingPercentage, 100);
    }
    assert.equal(result.quotas.rpm.resetAt, null);
    assert.equal(result.quotas.tpm.resetAt, null);
    assert.equal(result.quotas.rpd.resetAt, "2026-11-26T08:00:00.000Z");
  }
});

// ── Automatic model resolution, fallbacks & error/unknown handling ───────────

test("resolves most recently active in-scope model when omitted and falls back to gemini-3.5-flash-lite", async () => {
  const nowMs = Date.parse("2026-11-25T16:30:00.000Z");

  // No history rows yet -> falls back to default gemini-3.5-flash-lite
  const emptyRes = await getGeminiAiStudioUsage(
    "conn-empty",
    { id: "conn-empty", provider: "gemini" },
    { nowMs }
  );
  assert.equal(emptyRes.model, DEFAULT_GEMINI_AI_STUDIO_MODEL);
  assert.equal(emptyRes.model, "gemini-3.5-flash-lite");
  assert.ok(emptyRes.quotas);
  assert.equal(emptyRes.quotas.rpm.total, LIVE_RATE_LIMITS["gemini-3.5-flash-lite"].rpm);

  // Record an older in-scope model, a newer in-scope model, and an even newer out-of-scope model
  await recordUsage({
    connectionId: "conn-recent",
    model: "gemini-2.5-flash",
    timestamp: new Date(nowMs - 50_000).toISOString(),
    tokens: { input: 100 },
  });
  await recordUsage({
    connectionId: "conn-recent",
    model: "gemini/gemini-embedding-001",
    timestamp: new Date(nowMs - 20_000).toISOString(),
    tokens: { input: 250 },
  });
  await recordUsage({
    connectionId: "conn-recent",
    model: "lyria-3-clip",
    timestamp: new Date(nowMs - 5_000).toISOString(),
    tokens: { input: 500 },
  });

  const recentRes = await getGeminiAiStudioUsage(
    "conn-recent",
    { id: "conn-recent", provider: "gemini" },
    { nowMs }
  );
  assert.equal(recentRes.model, "gemini-embedding-001");
  assert.ok(recentRes.quotas);
  assert.equal(recentRes.quotas.rpm.used, 1);
  assert.equal(recentRes.quotas.rpm.total, LIVE_RATE_LIMITS["gemini-embedding-001"].rpm);
  assert.equal(recentRes.quotas.tpm.used, 250);
  assert.equal(recentRes.quotas.tpm.total, LIVE_RATE_LIMITS["gemini-embedding-001"].tpm);
  assert.equal(recentRes.quotas.rpd.total, LIVE_RATE_LIMITS["gemini-embedding-001"].rpd);
});

test("returns message without quotas for missing connectionId or unknown/zero-limit explicit models", async () => {
  const missingId = await getGeminiAiStudioUsage("", { provider: "gemini" });
  assert.equal(
    missingId.message,
    "Google AI Studio: connection id unavailable for usage tracking."
  );
  assert.equal("quotas" in missingId, false);

  for (const unknownModel of ["lyria-3-clip", "gemini/unknown-model", "gemini-2.5-pro"]) {
    const res = await getGeminiAiStudioUsage(
      "conn-unknown",
      { id: "conn-unknown", provider: "gemini" },
      { model: unknownModel }
    );
    assert.equal(res.plan, "Free Tier");
    assert.equal("quotas" in res, false, `must not invent quotas for ${unknownModel}`);
    assert.ok(typeof res.message === "string" && res.message.length > 0);
  }
});

test("honors explicit model resolution precedence across options, connection, and providerSpecificData", async () => {
  const nowMs = Date.parse("2026-11-25T17:00:00.000Z");

  const fromPsdDefault = await getGeminiAiStudioUsage(
    "conn-prec",
    {
      id: "conn-prec",
      provider: "gemini",
      providerSpecificData: { defaultModel: "gemma-4-31b-it" },
    },
    { nowMs }
  );
  assert.equal(fromPsdDefault.model, "gemma-4-31b-it");

  const fromPsdModel = await getGeminiAiStudioUsage(
    "conn-prec",
    {
      id: "conn-prec",
      provider: "gemini",
      providerSpecificData: { model: "gemini-embedding-001", defaultModel: "gemma-4-31b-it" },
    },
    { nowMs }
  );
  assert.equal(fromPsdModel.model, "gemini-embedding-001");

  const fromConnRequested = await getGeminiAiStudioUsage(
    "conn-prec",
    {
      id: "conn-prec",
      provider: "gemini",
      requestedModel: "gemini-2.5-flash",
      model: "gemini-3.1-flash-lite",
      providerSpecificData: { model: "gemini-embedding-001" },
    },
    { nowMs }
  );
  assert.equal(fromConnRequested.model, "gemini-2.5-flash");

  const fromOptions = await getGeminiAiStudioUsage(
    "conn-prec",
    {
      id: "conn-prec",
      provider: "gemini",
      requestedModel: "gemini-2.5-flash",
    },
    { model: "gemma-4-26b-a4b-it", nowMs }
  );
  assert.equal(fromOptions.model, "gemma-4-26b-a4b-it");
});

// ── forceRefresh propagation through getUsageForProvider ─────────────────────

test("getUsageForProvider dispatches gemini and propagates forceRefresh past the short cache", async () => {
  const conn = {
    id: "conn-cache",
    provider: "gemini",
    model: "gemini-3.5-flash-lite",
  };

  await recordUsage({
    connectionId: "conn-cache",
    model: "gemini-3.5-flash-lite",
    timestamp: new Date(Date.now() - 5_000).toISOString(),
    tokens: { input: 400, output: 100 },
  });

  const first = (await usage.getUsageForProvider(conn)) as Awaited<
    ReturnType<typeof getGeminiAiStudioUsage>
  >;
  assert.ok(first.quotas);
  assert.equal(first.quotas.rpm.used, 1);
  assert.equal(first.quotas.tpm.used, 400);
  assert.equal(first.quotas.rpd.used, 1);

  // Record a second request while first result is cached
  await recordUsage({
    connectionId: "conn-cache",
    model: "gemini-3.5-flash-lite",
    timestamp: new Date(Date.now() - 1_000).toISOString(),
    tokens: { input: 700, output: 300 },
  });

  // Unforced call returns cached snapshot
  const cached = (await usage.getUsageForProvider(conn, { forceRefresh: false })) as Awaited<
    ReturnType<typeof getGeminiAiStudioUsage>
  >;
  assert.ok(cached.quotas);
  assert.equal(cached.quotas.rpm.used, 1);
  assert.equal(cached.quotas.tpm.used, 400);

  // Forced call bypasses cache and observes the new row
  const refreshed = (await usage.getUsageForProvider(conn, { forceRefresh: true })) as Awaited<
    ReturnType<typeof getGeminiAiStudioUsage>
  >;
  assert.ok(refreshed.quotas);
  assert.equal(refreshed.quotas.rpm.used, 2);
  assert.equal(refreshed.quotas.tpm.used, 1_100);
  assert.equal(refreshed.quotas.rpd.used, 2);

  // Subsequent unforced call serves the updated cache entry
  const cachedAfterRefresh = (await usage.getUsageForProvider(conn)) as Awaited<
    ReturnType<typeof getGeminiAiStudioUsage>
  >;
  assert.ok(cachedAfterRefresh.quotas);
  assert.equal(cachedAfterRefresh.quotas.rpm.used, 2);
  assert.equal(cachedAfterRefresh.quotas.tpm.used, 1_100);
});

// ── Informational-only isolation (routing quotaCache, saturation, health) ────

test("informational predicates recognize gemini and localUsageHistory without affecting gemini-cli", () => {
  assert.equal(informational.isInformationalCreditProvider("gemini"), true);
  assert.equal(informational.isInformationalCreditProvider("GEMINI"), true);
  assert.equal(informational.isInformationalCreditProvider(null, { provider: "gemini" }), true);
  assert.equal(informational.isInformationalCreditProvider("gemini-cli"), false);
  assert.equal(informational.isInformationalCreditProvider("gemini_cli"), false);
  assert.equal(informational.isInformationalCreditProvider("gcli"), false);
  assert.equal(
    informational.isInformationalQuotaWindow({ quotaSource: GEMINI_AI_STUDIO_QUOTA_SOURCE }),
    true
  );
});

test("0%-remaining AI Studio estimates never populate routing quotaCache or block routing for other models", async () => {
  const futureReset = new Date(Date.now() + 60_000).toISOString();
  const connId = "conn-gemini-zero";

  quotaCache.setQuotaCache(connId, "gemini", {
    rpm: {
      used: 5,
      total: 5,
      remaining: 0,
      remainingPercentage: 0,
      resetAt: futureReset,
      fractionReported: true,
      quotaSource: GEMINI_AI_STUDIO_QUOTA_SOURCE,
      model: "gemini-2.5-flash",
    },
    tpm: {
      used: 250_000,
      total: 250_000,
      remaining: 0,
      remainingPercentage: 0,
      resetAt: futureReset,
      fractionReported: true,
      quotaSource: GEMINI_AI_STUDIO_QUOTA_SOURCE,
      model: "gemini-2.5-flash",
    },
    rpd: {
      used: 20,
      total: 20,
      remaining: 0,
      remainingPercentage: 0,
      resetAt: futureReset,
      fractionReported: true,
      quotaSource: GEMINI_AI_STUDIO_QUOTA_SOURCE,
      model: "gemini-2.5-flash",
    },
  });

  assert.equal(quotaCache.getQuotaCache(connId), null, "must not create routing cache entry");
  assert.deepEqual(
    quotaSnapshotsDb.getLatestQuotaSnapshotsForConnection(connId),
    [],
    "must not persist routing quota snapshots"
  );
  assert.equal(quotaCache.isAccountQuotaExhausted(connId), false);
  assert.equal(quotaCache.isQuotaExhaustedForRequest(connId, "gemini", "gemini-2.5-flash"), false);
  assert.equal(
    quotaCache.isQuotaExhaustedForRequest(connId, "gemini", "gemini-3.5-flash-lite"),
    false,
    "must not block routing for other Gemini models"
  );
  assert.equal(quotaCache.isQuotaExhaustedForRequest(connId, "gemini", null), false);

  // Saturation signals must also ignore gemini and localUsageHistory payloads
  assert.equal(await sat.getSaturation(connId, "gemini", { unit: "percent", window: "5h" }), 0);
  assert.equal(
    await sat.getSaturation(
      connId,
      "custom",
      { unit: "percent", window: "5h" },
      { provider: "gemini" }
    ),
    0
  );
  sat.__setGenericUsageFetcherForTests(async () => ({
    plan: "Free Tier",
    model: "gemini-2.5-flash",
    quotas: {
      rpm: {
        used: 5,
        total: 5,
        remainingPercentage: 0,
        quotaSource: GEMINI_AI_STUDIO_QUOTA_SOURCE,
      },
    },
  }));
  assert.equal(
    await sat.getSaturation("conn-local-sat", "other-provider", { unit: "percent", window: "5h" }),
    0,
    "generic saturation must skip localUsageHistory results"
  );
});

test("providerLimits live refresh with 0%-remaining AI Studio estimates never populates quotaCache or mutates connection health", async () => {
  const created = (await providersDb.createProviderConnection({
    provider: "gemini",
    authType: "apikey",
    name: "AI Studio Test Key",
    apiKey: "AIza-test-key-0001",
    isActive: true,
  })) as { id: string };

  // Seed pre-existing degraded connection state that must not be cleared or overwritten
  await providersDb.updateProviderConnection(created.id, {
    testStatus: "unavailable",
    lastError: "upstream 500",
    lastErrorType: "upstream_error",
    rateLimitedUntil: new Date(Date.now() + 120_000).toISOString(),
  });

  // Saturate all three windows (RPM, TPM, RPD) for gemini-2.5-flash (5 RPM, 250k TPM, 20 RPD)
  const limits = LIVE_RATE_LIMITS["gemini-2.5-flash"];
  const now = Date.now();
  const totalRequests = Math.max(limits.rpm, limits.rpd);
  for (let i = 0; i < totalRequests; i += 1) {
    await recordUsage({
      connectionId: created.id,
      model: "gemini-2.5-flash",
      timestamp: new Date(now - 5_000 + i).toISOString(),
      tokens: { input: Math.ceil(limits.tpm / totalRequests) + 1_000 },
    });
  }

  const { usage: live, connection } = await providerLimits.fetchLiveProviderLimits(created.id);
  const quotas = live.quotas as Record<string, { remainingPercentage?: number }>;
  assert.ok(quotas);
  assert.equal(quotas.rpm.remainingPercentage, 0);
  assert.equal(quotas.tpm.remainingPercentage, 0);
  assert.equal(quotas.rpd.remainingPercentage, 0);

  // Routing quota cache & exhaustion predicates remain untouched
  assert.equal(quotaCache.getQuotaCache(created.id), null, "no routing cache entry written");
  assert.deepEqual(quotaSnapshotsDb.getLatestQuotaSnapshotsForConnection(created.id), []);
  assert.equal(quotaCache.isAccountQuotaExhausted(created.id), false);
  assert.equal(
    quotaCache.isQuotaExhaustedForRequest(created.id, "gemini", "gemini-3.5-flash-lite"),
    false
  );

  // Connection health / error / recovery state remains untouched
  assert.equal(connection.testStatus, "unavailable");
  const stored = (await providersDb.getProviderConnectionById(created.id)) as {
    testStatus?: string;
    lastError?: string | null;
    lastErrorType?: string | null;
    rateLimitedUntil?: string | null;
  };
  assert.equal(stored.testStatus, "unavailable");
  assert.equal(stored.lastError, "upstream 500");
  assert.equal(stored.lastErrorType, "upstream_error");
  assert.ok(stored.rateLimitedUntil, "existing rateLimitedUntil must not be cleared");
});

// ── Stale / expired refresh detection (Provider Limits & server sync) ────────

test("shouldAutoRefreshQuota and shouldRefreshProviderLimitsCache refresh stale or expired gemini snapshots", () => {
  const baseMs = Date.parse("2026-11-25T14:00:00.000Z");
  const freshFetchedAt = new Date(baseMs - 5_000).toISOString();
  const staleFetchedAt = new Date(baseMs - 16_000).toISOString();
  const futureReset = new Date(baseMs + 30_000).toISOString();
  const pastReset = new Date(baseMs - 1_000).toISOString();
  const dayReset = "2026-11-26T08:00:00.000Z";

  const freshRawEntry = {
    plan: "Free Tier",
    model: "gemini-3.5-flash-lite",
    message: null,
    fetchedAt: freshFetchedAt,
    source: "manual",
    quotas: {
      rpm: {
        used: 1,
        total: 15,
        remainingPercentage: 93,
        resetAt: futureReset,
        quotaSource: GEMINI_AI_STUDIO_QUOTA_SOURCE,
      },
      tpm: {
        used: 1_000,
        total: 250_000,
        remainingPercentage: 99,
        resetAt: futureReset,
        quotaSource: GEMINI_AI_STUDIO_QUOTA_SOURCE,
      },
      rpd: {
        used: 1,
        total: 500,
        remainingPercentage: 99,
        resetAt: dayReset,
        quotaSource: GEMINI_AI_STUDIO_QUOTA_SOURCE,
      },
    },
  };

  const makeClientCached = (
    raw: typeof freshRawEntry,
    overrideQuotas?: Array<Record<string, unknown>>
  ) => ({
    quotas:
      overrideQuotas ??
      Object.entries(raw.quotas).map(([name, q]) => ({
        name,
        ...q,
        staleAfterReset: false,
      })),
    plan: raw.plan,
    model: raw.model,
    message: raw.message,
    raw,
  });

  const conn = { id: "conn-refresh", provider: "gemini", authType: "apikey" };

  // 1. Fresh snapshot (< 15s old, same UTC day, all resetAt in future) -> false
  assert.equal(
    providerLimitUtils.shouldAutoRefreshQuota("gemini", makeClientCached(freshRawEntry), baseMs),
    false
  );
  assert.equal(providerLimits.shouldRefreshProviderLimitsCache(conn, freshRawEntry, baseMs), false);

  // 2. Older than 15s cache TTL -> true
  const ttlStaleEntry = { ...freshRawEntry, fetchedAt: staleFetchedAt };
  assert.equal(
    providerLimitUtils.shouldAutoRefreshQuota("gemini", makeClientCached(ttlStaleEntry), baseMs),
    true
  );
  assert.equal(providerLimits.shouldRefreshProviderLimitsCache(conn, ttlStaleEntry, baseMs), true);

  // 3. Past rolling window resetAt (even when fetchedAt is only 5s old) -> true
  const expiredWindowEntry = {
    ...freshRawEntry,
    quotas: {
      ...freshRawEntry.quotas,
      rpm: { ...freshRawEntry.quotas.rpm, resetAt: pastReset },
    },
  };
  assert.equal(
    providerLimitUtils.shouldAutoRefreshQuota(
      "gemini",
      makeClientCached(expiredWindowEntry),
      baseMs
    ),
    true
  );
  assert.equal(
    providerLimits.shouldRefreshProviderLimitsCache(conn, expiredWindowEntry, baseMs),
    true
  );

  // 4. UTC midnight within same Pacific day is NOT stale; PST (08:00Z) & PDT (07:00Z) rollovers ARE stale
  for (const [fetchedAt, nowIso, rpdReset, expected] of [
    ["2026-11-25T23:59:55.000Z", "2026-11-26T00:00:02.000Z", "2026-11-26T08:00:00.000Z", false],
    ["2026-11-26T07:59:55.000Z", "2026-11-26T08:00:02.000Z", "2026-11-27T08:00:00.000Z", true],
    ["2026-06-15T06:59:55.000Z", "2026-06-15T07:00:02.000Z", "2026-06-16T07:00:00.000Z", true],
  ] as const) {
    const entry = {
      ...freshRawEntry,
      fetchedAt,
      quotas: {
        rpm: { ...freshRawEntry.quotas.rpm, resetAt: null },
        tpm: { ...freshRawEntry.quotas.tpm, resetAt: null },
        rpd: { ...freshRawEntry.quotas.rpd, resetAt: rpdReset },
      },
    };
    const ts = Date.parse(nowIso);
    assert.equal(
      providerLimitUtils.shouldAutoRefreshQuota("gemini", makeClientCached(entry), ts),
      expected
    );
    assert.equal(providerLimits.shouldRefreshProviderLimitsCache(conn, entry, ts), expected);
  }

  // 5. Missing/empty quotas -> true
  assert.equal(providerLimitUtils.shouldAutoRefreshQuota("gemini", undefined, baseMs), true);
  assert.equal(providerLimits.shouldRefreshProviderLimitsCache(conn, undefined, baseMs), true);
});

// ── Registration, cache serialization, & Provider Limits UI parsing checks ───

test("registers gemini for usage visibility without enrolling it in routing USAGE_FETCHER_PROVIDERS", () => {
  assert.ok(
    (FETCHER_PROVIDERS as readonly string[]).includes("gemini"),
    "gemini must be registered in open-sse/services/usage/fetcherProviders.ts"
  );
  assert.equal(
    (usage.USAGE_FETCHER_PROVIDERS as readonly string[]).includes("gemini"),
    false,
    "gemini must NOT be added to open-sse/services/usage.ts routing USAGE_FETCHER_PROVIDERS in Phase B"
  );
  assert.ok(
    USAGE_SUPPORTED_PROVIDERS.includes("gemini"),
    "gemini must be registered in USAGE_SUPPORTED_PROVIDERS"
  );
  assert.ok(
    providerLimits.PROVIDER_LIMITS_APIKEY_PROVIDERS.has("gemini"),
    "gemini must be registered in PROVIDER_LIMITS_APIKEY_PROVIDERS"
  );
  assert.equal(
    providerLimits.isSupportedUsageConnection({
      id: "conn-gemini-apikey",
      provider: "gemini",
      authType: "apikey",
    }),
    true
  );
  assert.equal(
    providerLimits.isSupportedUsageConnection({
      id: "conn-gemini-api-key",
      provider: "gemini",
      authType: "api_key",
    }),
    true
  );
});

test("persists resolvedModel through ProviderLimitsCacheEntry serialization and surfaces it via parseQuotaData", async () => {
  const nowMs = Date.now();
  await recordUsage({
    connectionId: "conn-ui",
    model: "gemini-2.5-flash",
    timestamp: new Date(nowMs - 2_000).toISOString(),
    tokens: { input: 1_250, output: 250 },
  });

  const payload = await getGeminiAiStudioUsage(
    "conn-ui",
    { id: "conn-ui", provider: "gemini" },
    { nowMs }
  );

  // Round-trip through ProviderLimitsCacheEntry & SQLite key_value persistence
  const cacheEntry = providerLimitsCache.toProviderLimitsCacheEntry(
    payload as unknown as Record<string, unknown>,
    "manual",
    new Date(nowMs).toISOString()
  );
  assert.equal(cacheEntry.model, "gemini-2.5-flash");

  providerLimitsDb.setProviderLimitsCache("conn-ui", cacheEntry);
  const loaded = providerLimitsDb.getProviderLimitsCache("conn-ui");
  assert.ok(loaded);
  assert.equal(loaded.model, "gemini-2.5-flash");

  const parsed = providerLimitUtils.parseQuotaData("gemini", loaded);
  assert.equal(providerLimitUtils.hasFixedQuotaOrder("gemini"), true);
  assert.equal(parsed.length, 3);
  assert.deepEqual(
    parsed.map((q: { name: string }) => q.name),
    ["rpm", "tpm", "rpd"]
  );
  assert.deepEqual(
    parsed.map((q: { displayName?: string }) => q.displayName),
    ["RPM", "TPM", "RPD"]
  );
  for (const row of parsed) {
    assert.equal(row.model, "gemini-2.5-flash");
    assert.equal(row.fractionReported, true);
    assert.equal(row.quotaSource, GEMINI_AI_STUDIO_QUOTA_SOURCE);
    assert.ok(typeof row.resetAt === "string" && row.resetAt.length > 0);
  }

  // Informational AI Studio windows must never be cutoff-editable
  assert.equal(providerLimitUtils.computeCanEditCutoff(parsed), false);

  // Top-level model falls back onto parsed windows even if individual window omits `model`,
  // and RPM → TPM → RPD order stays fixed regardless of input key order or remaining %.
  const topLevelOnly = providerLimitUtils.parseQuotaData("gemini", {
    plan: "Free Tier",
    model: "gemma-4-31b-it",
    quotas: {
      rpd: { used: 100, total: 100, remainingPercentage: 0, displayName: "RPD" },
      tpm: { used: 50, total: 100, remainingPercentage: 50, displayName: "TPM" },
      rpm: { used: 0, total: 100, remainingPercentage: 100, displayName: "RPM" },
    },
  });
  assert.deepEqual(
    topLevelOnly.map((q: { name: string }) => q.name),
    ["rpm", "tpm", "rpd"]
  );
  assert.deepEqual(
    providerLimitUtils.topQuotas(topLevelOnly, 3, "gemini").map((q: { name: string }) => q.name),
    ["rpm", "tpm", "rpd"]
  );
  for (const row of topLevelOnly) {
    assert.equal(row.model, "gemma-4-31b-it");
  }
});

test("normalizeGeminiAiStudioModelId matches geminiRateLimitTracker prefix/suffix rules", () => {
  assert.equal(normalizeGeminiAiStudioModelId("gemini-3.5-flash-lite"), "gemini-3.5-flash-lite");
  assert.equal(
    normalizeGeminiAiStudioModelId("  gemini/models/gemini-3.5-flash-lite-preview  "),
    "gemini-3.5-flash-lite"
  );
  assert.equal(
    normalizeGeminiAiStudioModelId("google/gemini-2.5-flash-latest"),
    "gemini-2.5-flash"
  );
  assert.equal(normalizeGeminiAiStudioModelId("gemini/"), "");
  assert.equal(normalizeGeminiAiStudioModelId("models/"), "");
});
