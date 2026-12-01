import test from "node:test";
import assert from "node:assert/strict";
import fs, { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.APP_LOG_TO_FILE ||= "false";
const originalDataDir = process.env.DATA_DIR;
const createdDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-gemini-phase-d-"));
process.env.DATA_DIR = createdDataDir;

const core = await import("../../src/lib/db/core.ts");
core.resetDbInstance();

const tracker = await import("../../open-sse/services/geminiRateLimitTracker.ts");
const fallback = await import("../../open-sse/services/accountFallback.ts");
const { RateLimitReason } = await import("../../open-sse/config/constants.ts");
const providersDb = await import("../../src/lib/db/providers.ts");
const auth = await import("../../src/sse/services/auth.ts");

const selfHeal = await import("../../open-sse/services/geminiQuotaSelfHeal.ts").catch(() => null);

const RATE_LIMITS_PATH = new URL("../../open-sse/config/geminiRateLimits.json", import.meta.url);
const INITIAL_STATIC_JSON = readFileSync(RATE_LIMITS_PATH, "utf8");

function makeGoogle429Body(opts: {
  quotaId?: string;
  quotaMetric?: string;
  quotaValue?: string | number;
  quotaLimitValue?: string | number;
  model?: string;
  retryDelay?: string;
  message?: string;
  wrapInArray?: boolean;
}): string {
  const details: unknown[] = [];
  if (
    opts.quotaId ||
    opts.quotaMetric ||
    opts.quotaValue !== undefined ||
    opts.quotaLimitValue !== undefined
  ) {
    const violation: Record<string, unknown> = {};
    if (opts.quotaMetric) violation.quotaMetric = opts.quotaMetric;
    if (opts.quotaId) violation.quotaId = opts.quotaId;
    if (opts.quotaValue !== undefined) violation.quotaValue = String(opts.quotaValue);
    if (opts.quotaLimitValue !== undefined)
      violation.quotaLimitValue = String(opts.quotaLimitValue);
    if (opts.model) violation.quotaDimensions = { location: "global", model: opts.model };
    details.push({
      "@type": "type.googleapis.com/google.rpc.QuotaFailure",
      violations: [violation],
    });
  }
  if (opts.retryDelay) {
    details.push({
      "@type": "type.googleapis.com/google.rpc.RetryInfo",
      retryDelay: opts.retryDelay,
    });
  }
  const payload = {
    error: {
      code: 429,
      message:
        opts.message ??
        "You exceeded your current quota, please check your plan and billing details.",
      status: "RESOURCE_EXHAUSTED",
      details,
    },
  };
  return JSON.stringify(opts.wrapInArray ? [payload] : payload);
}

test.beforeEach(() => {
  tracker.resetCounters();
  fallback.clearAllModelLockouts();
  const db = core.getDbInstance();
  db.prepare("DELETE FROM provider_connections").run();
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

// ── Phase D(a): RetryInfo retryDelay + daily PT midnight cooldown feeding ────

test("D(a): google.rpc.RetryInfo retryDelay feeds exact per-connection cooldown into checkFallbackError and markAccountUnavailable", async () => {
  assert.ok(selfHeal, "open-sse/services/geminiQuotaSelfHeal.ts must exist");

  const connA = (await providersDb.createProviderConnection({
    provider: "gemini",
    authType: "apikey",
    name: "Gemini D-A",
    apiKey: "AIza-d-a",
    isActive: true,
  })) as { id: string };
  const connB = (await providersDb.createProviderConnection({
    provider: "gemini",
    authType: "apikey",
    name: "Gemini D-B",
    apiKey: "AIza-d-b",
    isActive: true,
  })) as { id: string };

  const body = makeGoogle429Body({
    quotaMetric: "generativelanguage.googleapis.com/generate_content_free_tier_requests",
    quotaId: "GenerateRequestsPerMinutePerProjectPerModel-FreeTier",
    quotaValue: "5",
    model: "gemini-2.5-flash",
    retryDelay: "37.4s",
  });

  const decision = fallback.checkFallbackError(429, body, 0, "gemini-2.5-flash", "gemini");
  assert.equal(decision.shouldFallback, true);
  assert.equal(decision.reason, RateLimitReason.RATE_LIMIT_EXCEEDED);
  assert.equal(decision.usedUpstreamRetryHint, true);
  assert.equal(decision.retryHintSource, "google_rpc_retry_info");
  assert.equal(decision.cooldownMs, 37_400);

  // Feed through markAccountUnavailable for connA -> lockout scoped to connA (~37.4s)
  const mark = await auth.markAccountUnavailable(connA.id, 429, body, "gemini", "gemini-2.5-flash");
  assert.equal(mark.shouldFallback, true);
  assert.ok(
    mark.cooldownMs >= 36_000 && mark.cooldownMs <= 38_000,
    `expected ~37400ms cooldown for connA, got ${mark.cooldownMs}ms`
  );

  const lockA = fallback.getModelLockoutInfo("gemini", connA.id, "gemini-2.5-flash");
  const lockB = fallback.getModelLockoutInfo("gemini", connB.id, "gemini-2.5-flash");
  assert.ok(lockA && lockA.remainingMs > 30_000, "connA must hold ~37s model lockout");
  assert.equal(lockB, null, "connB must NOT be locked by connA's 429");
});

test("D(a): daily QuotaFailure without RetryInfo aligns per-connection cooldown to next Pacific midnight", async () => {
  assert.ok(selfHeal, "open-sse/services/geminiQuotaSelfHeal.ts must exist");

  const connA = (await providersDb.createProviderConnection({
    provider: "gemini",
    authType: "apikey",
    name: "Gemini Daily A",
    apiKey: "AIza-daily-a",
    isActive: true,
  })) as { id: string };

  const body = makeGoogle429Body({
    quotaMetric: "generativelanguage.googleapis.com/generate_content_free_tier_requests",
    quotaId: "GenerateRequestsPerDayPerProjectPerModel-FreeTier",
    quotaValue: "20",
    model: "gemini-2.5-flash",
  });

  const expectedPtResetMs = (
    tracker as unknown as { getMsUntilNextPacificMidnight: () => number }
  ).getMsUntilNextPacificMidnight();

  const decision = fallback.checkFallbackError(429, body, 0, "gemini-2.5-flash", "gemini");
  assert.equal(decision.shouldFallback, true);
  assert.equal(decision.reason, RateLimitReason.QUOTA_EXHAUSTED);
  assert.equal(decision.dailyQuotaExhausted, true);
  assert.ok(
    Math.abs(decision.cooldownMs - expectedPtResetMs) <= 5_000,
    `expected daily cooldown ~${expectedPtResetMs}ms (next PT midnight), got ${decision.cooldownMs}ms`
  );

  // Must bypass the default ~20min maxCooldownMs cap in markAccountUnavailable
  const mark = await auth.markAccountUnavailable(connA.id, 429, body, "gemini", "gemini-2.5-flash");
  assert.equal(mark.shouldFallback, true);
  assert.ok(
    Math.abs(mark.cooldownMs - expectedPtResetMs) <= 5_000,
    `expected markAccountUnavailable daily cooldown ~${expectedPtResetMs}ms, got ${mark.cooldownMs}ms`
  );
});

test("D(a): array-wrapped Google RPC 429 JSON is parsed identically and PT midnight handles PST/PDT", () => {
  assert.ok(selfHeal, "open-sse/services/geminiQuotaSelfHeal.ts must exist");

  const arrayBody = makeGoogle429Body({
    quotaMetric: "generativelanguage.googleapis.com/generate_content_free_tier_input_token_count",
    quotaId: "GenerateContentInputTokensPerModelPerMinute-FreeTier",
    quotaValue: "16000",
    model: "gemma-4-31b-it",
    retryDelay: "42s",
    wrapInArray: true,
  });

  const decision = fallback.checkFallbackError(429, arrayBody, 0, "gemma-4-31b-it", "gemini");
  assert.equal(decision.reason, RateLimitReason.RATE_LIMIT_EXCEEDED);
  assert.equal(decision.cooldownMs, 42_000);
  assert.equal(decision.retryHintSource, "google_rpc_retry_info");

  // Winter PST (UTC-8): 2026-01-15T23:00:00Z is 15:00 PST -> 9 hours until midnight PT (08:00Z)
  const pstNow = Date.parse("2026-01-15T23:00:00.000Z");
  const pstMs = (
    tracker as unknown as { getMsUntilNextPacificMidnight: (nowMs?: number) => number }
  ).getMsUntilNextPacificMidnight(pstNow);
  assert.equal(pstMs, 9 * 60 * 60 * 1000);

  // Summer PDT (UTC-7): 2026-07-15T23:00:00Z is 16:00 PDT -> 8 hours until midnight PT (07:00Z)
  const pdtNow = Date.parse("2026-07-15T23:00:00.000Z");
  const pdtMs = (
    tracker as unknown as { getMsUntilNextPacificMidnight: (nowMs?: number) => number }
  ).getMsUntilNextPacificMidnight(pdtNow);
  assert.equal(pdtMs, 8 * 60 * 60 * 1000);
});

// ── Phase D(b): Bounded + cached static-table total self-healing ─────────────

test("D(b): observed 429 QuotaFailure syncs mismatched totals per (connectionId, model) without mutating static JSON", () => {
  assert.ok(selfHeal, "open-sse/services/geminiQuotaSelfHeal.ts must exist");
  const observe = selfHeal.observeGemini429Response;
  const getEffective = (
    tracker as unknown as {
      getEffectiveModelLimits: (
        modelId: string,
        opts?: {
          connectionId?: string | null;
          rateLimitOverrides?: Record<string, number> | null;
          tier?: string | null;
          nowMs?: number;
        }
      ) => { rpm: number; rpd: number; tpm: number; tpd: number };
    }
  ).getEffectiveModelLimits;

  // Baseline for free-tier gemini-2.5-flash is rpm=5, rpd=20, tpm=250000
  assert.deepEqual(getEffective("gemini-2.5-flash", { connectionId: "conn-heal", tier: "free" }), {
    rpm: 5,
    rpd: 20,
    tpm: 250_000,
    tpd: 0,
  });

  // Google reports RPD limit changed from 20 -> 10 and TPM changed from 250000 -> 100000
  const rpd429 = makeGoogle429Body({
    quotaMetric: "generativelanguage.googleapis.com/generate_content_free_tier_requests",
    quotaId: "GenerateRequestsPerDayPerProjectPerModel-FreeTier",
    quotaValue: "10",
    model: "gemini-2.5-flash",
  });
  const tpm429 = makeGoogle429Body({
    quotaMetric: "generativelanguage.googleapis.com/generate_content_free_tier_input_token_count",
    quotaId: "GenerateContentInputTokensPerModelPerMinute-FreeTier",
    quotaLimitValue: "100000",
    model: "gemini-2.5-flash",
    retryDelay: "15s",
  });

  observe("gemini-2.5-flash", rpd429, "conn-heal");
  observe("gemini-2.5-flash", tpm429, "conn-heal");

  // conn-heal immediately sees self-healed totals (free & unclassified inherit static rpm: 5; paid omits static rpm)
  assert.deepEqual(getEffective("gemini-2.5-flash", { connectionId: "conn-heal", tier: "free" }), {
    rpm: 5,
    rpd: 10,
    tpm: 100_000,
    tpd: 0,
  });
  assert.deepEqual(getEffective("gemini-2.5-flash", { connectionId: "conn-heal" }), {
    rpm: 5,
    rpd: 10,
    tpm: 100_000,
    tpd: 0,
  });
  assert.deepEqual(getEffective("gemini-2.5-flash", { connectionId: "conn-heal", tier: "paid" }), {
    rpm: 0,
    rpd: 10,
    tpm: 100_000,
    tpd: 0,
  });

  // Explicit user rateLimitOverrides STILL wins over observed 429 synced limits
  assert.deepEqual(
    getEffective("gemini-2.5-flash", {
      connectionId: "conn-heal",
      tier: "free",
      rateLimitOverrides: { rpd: 500 },
    }),
    {
      rpm: 5,
      rpd: 500,
      tpm: 100_000,
      tpd: 0,
    }
  );

  // Other connection conn-other still sees static defaults when classified free (isolated)
  assert.deepEqual(getEffective("gemini-2.5-flash", { connectionId: "conn-other", tier: "free" }), {
    rpm: 5,
    rpd: 20,
    tpm: 250_000,
    tpd: 0,
  });

  // Pre-dispatch exhaustion check on conn-heal now enforces the self-healed RPD=10
  for (let i = 0; i < 10; i++) {
    (tracker.incrementDailyRequestCount as (m: string, c?: string) => void)(
      "gemini-2.5-flash",
      "conn-heal"
    );
  }
  assert.equal(
    (tracker.isRpdExhausted as (m: string, c?: string) => boolean)("gemini-2.5-flash", "conn-heal"),
    true
  );

  // Static registry helper & file on disk must NEVER be mutated
  assert.deepEqual(tracker.getModelLimits("gemini-2.5-flash"), {
    rpm: 5,
    rpd: 20,
    tpm: 250_000,
  });
  assert.equal(readFileSync(RATE_LIMITS_PATH, "utf8"), INITIAL_STATIC_JSON);
});

test("D(b): synced totals reject out-of-bounds values, enforce bounded cache size, and expire after TTL", () => {
  assert.ok(selfHeal, "open-sse/services/geminiQuotaSelfHeal.ts must exist");
  const {
    observeGemini429Response,
    getSyncedLimitCacheSize,
    MAX_SYNCED_LIMIT_ENTRIES,
    SYNCED_LIMIT_TTL_MS,
  } = selfHeal;
  const getEffective = (
    tracker as unknown as {
      getEffectiveModelLimits: (
        modelId: string,
        opts?: { connectionId?: string | null; tier?: string | null; nowMs?: number }
      ) => { rpm: number; rpd: number; tpm: number; tpd: number };
    }
  ).getEffectiveModelLimits;

  // Out-of-bounds values must be ignored (0, negative, absurdly huge, TPM < 100)
  for (const badVal of ["0", "-5", "9999999999999", "not-a-number"]) {
    observeGemini429Response(
      "gemini-2.5-flash",
      makeGoogle429Body({
        quotaId: "GenerateRequestsPerMinutePerProjectPerModel-FreeTier",
        quotaValue: badVal,
        model: "gemini-2.5-flash",
      }),
      "conn-bounds"
    );
  }
  observeGemini429Response(
    "gemini-2.5-flash",
    makeGoogle429Body({
      quotaId: "GenerateContentInputTokensPerModelPerMinute-FreeTier",
      quotaValue: "10", // below TPM min bound (100)
      model: "gemini-2.5-flash",
    }),
    "conn-bounds"
  );
  assert.deepEqual(
    getEffective("gemini-2.5-flash", { connectionId: "conn-bounds", tier: "free" }),
    {
      rpm: 5,
      rpd: 20,
      tpm: 250_000,
      tpd: 0,
    }
  );

  // TTL expiry: valid synced entry expires after SYNCED_LIMIT_TTL_MS
  const t0 = Date.parse("2026-11-25T12:00:00.000Z");
  observeGemini429Response(
    "gemini-2.5-flash",
    makeGoogle429Body({
      quotaId: "GenerateRequestsPerMinutePerProjectPerModel-FreeTier",
      quotaValue: "12",
      model: "gemini-2.5-flash",
    }),
    "conn-ttl",
    t0
  );
  assert.equal(
    getEffective("gemini-2.5-flash", { connectionId: "conn-ttl", tier: "free", nowMs: t0 + 1000 })
      .rpm,
    12
  );
  assert.equal(
    getEffective("gemini-2.5-flash", {
      connectionId: "conn-ttl",
      tier: "free",
      nowMs: t0 + SYNCED_LIMIT_TTL_MS + 1,
    }).rpm,
    5,
    "synced entry must expire back to static value after TTL"
  );

  // Cache capacity cap: inserting more than MAX_SYNCED_LIMIT_ENTRIES never exceeds cap
  assert.ok(MAX_SYNCED_LIMIT_ENTRIES > 0 && MAX_SYNCED_LIMIT_ENTRIES <= 1024);
  for (let i = 0; i < MAX_SYNCED_LIMIT_ENTRIES + 40; i++) {
    observeGemini429Response(
      "gemini-2.5-flash",
      makeGoogle429Body({
        quotaId: "GenerateRequestsPerMinutePerProjectPerModel-FreeTier",
        quotaValue: "15",
        model: "gemini-2.5-flash",
      }),
      `conn-cap-${i}`,
      t0
    );
  }
  assert.ok(
    getSyncedLimitCacheSize() <= MAX_SYNCED_LIMIT_ENTRIES,
    `cache size ${getSyncedLimitCacheSize()} must stay <= ${MAX_SYNCED_LIMIT_ENTRIES}`
  );
});

// ── R2 Remediation Test (Finding 5): QuotaFailure details + daily vs short RetryInfo

test("R2 #5: daily QuotaFailure with short RetryInfo preserves daily QUOTA_EXHAUSTED PT-midnight cooldown through handleChat -> markAccountUnavailable", async () => {
  assert.ok(selfHeal, "open-sse/services/geminiQuotaSelfHeal.ts must exist");
  const { handleChat } = await import("../../src/sse/handlers/chat.ts");

  const connA = (await providersDb.createProviderConnection({
    provider: "gemini",
    authType: "apikey",
    name: "Gemini Daily+ShortRetry A",
    apiKey: "AIza-daily-short-A",
    isActive: true,
    priority: 1,
    providerSpecificData: {
      forceStream: false,
      baseUrl: "https://gemini-r2-5.example.test/v1beta/models",
    },
  })) as { id: string };

  const connB = (await providersDb.createProviderConnection({
    provider: "gemini",
    authType: "apikey",
    name: "Gemini Daily+ShortRetry B",
    apiKey: "AIza-daily-short-B",
    isActive: true,
    priority: 2,
    providerSpecificData: {
      forceStream: false,
      baseUrl: "https://gemini-r2-5.example.test/v1beta/models",
    },
  })) as { id: string };

  // Google 429 with generic error.message (no quotaId in message!) plus BOTH
  // a daily QuotaFailure (quotaId=...PerDay...) AND a short 30s RetryInfo.
  const dailyWithShortRetryBody = makeGoogle429Body({
    message: "You exceeded your current quota, please check your plan and billing details.",
    quotaMetric: "generativelanguage.googleapis.com/generate_content_free_tier_requests",
    quotaId: "GenerateRequestsPerDayPerProjectPerModel-FreeTier",
    quotaValue: "20",
    model: "gemini-2.5-flash",
    retryDelay: "30s",
  });

  // 1. Direct checkFallbackError with structured body must NOT downgrade daily to 30s
  const expectedPtResetMs = (
    tracker as unknown as { getMsUntilNextPacificMidnight: () => number }
  ).getMsUntilNextPacificMidnight();
  const directDecision = fallback.checkFallbackError(
    429,
    "You exceeded your current quota, please check your plan and billing details.",
    0,
    "gemini-2.5-flash",
    "gemini",
    null,
    null,
    null,
    null,
    connA.id,
    JSON.parse(dailyWithShortRetryBody)
  );
  assert.equal(directDecision.reason, RateLimitReason.QUOTA_EXHAUSTED);
  assert.equal(directDecision.dailyQuotaExhausted, true);
  assert.ok(
    Math.abs(directDecision.cooldownMs - expectedPtResetMs) <= 5_000,
    `expected PT-midnight cooldown ~${expectedPtResetMs}ms (not 30s), got ${directDecision.cooldownMs}ms`
  );

  // 2. End-to-end handleChat: connA receives the 429 JSON, rotates to connB (200),
  // and connA receives the full PT-midnight model lockout (NOT a 30s cooldown!).
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_input, init = {}) => {
    const hdrs = new Headers(init.headers as HeadersInit);
    const key = hdrs.get("x-goog-api-key") || "";
    if (key === "AIza-daily-short-A") {
      return new Response(dailyWithShortRetryBody, {
        status: 429,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(
      JSON.stringify({
        candidates: [{ content: { parts: [{ text: "ok from B" }] }, finishReason: "STOP" }],
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
      }),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  };

  try {
    const body = {
      model: "gemini/gemini-2.5-flash",
      messages: [{ role: "user", content: "test daily fallback" }],
      stream: false,
    };
    const req = new Request("http://localhost/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const res = await handleChat(req, {
      endpoint: "/v1/chat/completions",
      body,
      headers: new Headers({ "content-type": "application/json" }),
    });
    assert.equal(res.status, 200);
    await res.text();

    const lockA = fallback.getModelLockoutInfo("gemini", connA.id, "gemini-2.5-flash");
    const lockB = fallback.getModelLockoutInfo("gemini", connB.id, "gemini-2.5-flash");
    assert.ok(lockA, "connA must hold a model lockout after daily QuotaFailure");
    assert.ok(
      Math.abs(lockA.remainingMs - expectedPtResetMs) <= 10_000,
      `expected connA lockout ~${expectedPtResetMs}ms (PT midnight), got ${lockA.remainingMs}ms`
    );
    assert.equal(lockB, null, "connB must not be locked");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Issue #43: metric-less 429 + local RPD exhaustion yields Pacific-midnight cooldown (PST & PDT) for free-tier keys", (t) => {
  assert.ok(selfHeal, "open-sse/services/geminiQuotaSelfHeal.ts must exist");
  const model = "gemini-2.5-flash"; // RPD = 20

  for (const [label, nowIso, expectedMs] of [
    ["PDT", "2026-07-15T23:00:00.000Z", 8 * 60 * 60 * 1000], // 16:00 PDT -> 07:00Z = 8h (UTC midnight would be 1h)
    ["PST", "2026-01-15T23:00:00.000Z", 9 * 60 * 60 * 1000], // 15:00 PST -> 08:00Z = 9h (UTC midnight would be 1h)
  ] as const) {
    tracker.resetCounters();
    fallback.clearAllModelLockouts();
    const fixedNowMs = Date.parse(nowIso);
    const mockNow = t.mock.method(Date, "now", () => fixedNowMs);
    const connId = `conn-metricless-${label}`;
    try {
      for (let i = 0; i < 20; i += 1) {
        tracker.incrementDailyRequestCount(model, connId, fixedNowMs);
      }
      assert.equal(tracker.isRpdExhausted(model, connId), true);

      const decision = fallback.checkFallbackError(
        429,
        "You exceeded your current quota, please check your plan and billing details.",
        0,
        model,
        "gemini",
        null,
        null,
        null,
        null,
        connId,
        undefined,
        { tier: "free" }
      );
      assert.equal(decision.shouldFallback, true, `${label}: shouldFallback`);
      assert.equal(decision.reason, RateLimitReason.QUOTA_EXHAUSTED, `${label}: reason`);
      assert.equal(decision.dailyQuotaExhausted, true, `${label}: dailyQuotaExhausted`);
      assert.equal(
        decision.cooldownMs,
        expectedMs,
        `${label}: cooldownMs must equal next PT midnight`
      );
      assert.equal(
        decision.quotaResetHintMs,
        expectedMs,
        `${label}: quotaResetHintMs must equal next PT midnight`
      );
    } finally {
      mockNow.mock.restore();
    }
  }
});

test("Issue #43 R1 P2: metric-less 429 daily classification respects tier and rateLimitOverrides (free vs paid vs unclassified)", async (t) => {
  assert.ok(selfHeal, "open-sse/services/geminiQuotaSelfHeal.ts must exist");
  const model = "gemini-2.5-flash"; // static free-tier RPD = 20
  const metricless429 =
    "You exceeded your current quota, please check your plan and billing details.";
  const fixedNowMs = Date.parse("2026-07-15T23:00:00.000Z"); // 16:00 PDT -> 8h to PT midnight
  const expectedPtMs = 8 * 60 * 60 * 1000;
  const mockNow = t.mock.method(Date, "now", () => fixedNowMs);
  tracker.setGeminiFreeTierEnforcementMode("auto");

  try {
    const connFree = (await providersDb.createProviderConnection({
      provider: "gemini",
      authType: "apikey",
      name: "Gemini Free Tier",
      apiKey: "AIza-free-tier",
      isActive: true,
      providerSpecificData: { tier: "free" },
    })) as { id: string };

    const connPaid = (await providersDb.createProviderConnection({
      provider: "gemini",
      authType: "apikey",
      name: "Gemini Paid Tier",
      apiKey: "AIza-paid-tier",
      isActive: true,
      providerSpecificData: { tier: "paid" },
    })) as { id: string };

    const connUnclassified = (await providersDb.createProviderConnection({
      provider: "gemini",
      authType: "apikey",
      name: "Gemini Unclassified",
      apiKey: "AIza-unclassified",
      isActive: true,
      providerSpecificData: {},
    })) as { id: string };

    const connUnclassifiedOverride = (await providersDb.createProviderConnection({
      provider: "gemini",
      authType: "apikey",
      name: "Gemini Unclassified Override",
      apiKey: "AIza-unclassified-override",
      isActive: true,
      providerSpecificData: {},
      rateLimitOverrides: { rpd: 20 },
    })) as { id: string };

    const connOptOut = (await providersDb.createProviderConnection({
      provider: "gemini",
      authType: "apikey",
      name: "Gemini Opt-Out",
      apiKey: "AIza-opt-out",
      isActive: true,
      providerSpecificData: { rateLimitOptOut: true },
    })) as { id: string };

    for (const conn of [
      connFree,
      connPaid,
      connUnclassified,
      connUnclassifiedOverride,
      connOptOut,
    ]) {
      for (let i = 0; i < 20; i += 1) {
        tracker.incrementDailyRequestCount(model, conn.id, fixedNowMs);
      }
    }

    // (a) Free-tier key at RPD cap -> Pacific-midnight daily lockout
    const freeDecision = fallback.checkFallbackError(
      429,
      metricless429,
      0,
      model,
      "gemini",
      null,
      null,
      null,
      null,
      connFree.id,
      undefined,
      { providerSpecificData: { tier: "free" } }
    );
    assert.equal(freeDecision.reason, RateLimitReason.QUOTA_EXHAUSTED);
    assert.equal(freeDecision.dailyQuotaExhausted, true);
    assert.equal(freeDecision.cooldownMs, expectedPtMs);

    // Free-tier key with raised rateLimitOverrides.rpd=500 -> NOT exhausted at 20 requests
    const freeRaisedDecision = fallback.checkFallbackError(
      429,
      metricless429,
      0,
      model,
      "gemini",
      null,
      null,
      null,
      null,
      connFree.id,
      undefined,
      { providerSpecificData: { tier: "free" }, rateLimitOverrides: { rpd: 500 } }
    );
    assert.equal(freeRaisedDecision.reason, RateLimitReason.RATE_LIMIT_EXCEEDED);
    assert.ok(!freeRaisedDecision.dailyQuotaExhausted);

    // (b) Paid key at same 20 recorded requests -> retryable RATE_LIMIT_EXCEEDED, NOT daily lockout
    const paidDecision = fallback.checkFallbackError(
      429,
      metricless429,
      0,
      model,
      "gemini",
      null,
      null,
      null,
      null,
      connPaid.id,
      undefined,
      { providerSpecificData: { tier: "paid" } }
    );
    assert.equal(paidDecision.reason, RateLimitReason.RATE_LIMIT_EXCEEDED);
    assert.ok(!paidDecision.dailyQuotaExhausted, "paid key must not set dailyQuotaExhausted");
    assert.ok(
      paidDecision.cooldownMs < 5 * 60 * 1000,
      `paid key must get short retryable backoff, got ${paidDecision.cooldownMs}ms`
    );

    // (c) Unclassified key with no overrides (auto mode, Issue #44 / #47) -> defaults to free-tier RPD cap
    const unclassifiedDecision = fallback.checkFallbackError(
      429,
      metricless429,
      0,
      model,
      "gemini",
      null,
      null,
      null,
      null,
      connUnclassified.id
    );
    assert.equal(unclassifiedDecision.reason, RateLimitReason.QUOTA_EXHAUSTED);
    assert.equal(
      unclassifiedDecision.dailyQuotaExhausted,
      true,
      "unclassified key in auto mode enforces free-tier RPD cap"
    );
    assert.equal(unclassifiedDecision.cooldownMs, expectedPtMs);

    // Explicit opt-out key (rateLimitOptOut: true) at same 20 requests -> retryable, NOT daily lockout
    const optOutDecision = fallback.checkFallbackError(
      429,
      metricless429,
      0,
      model,
      "gemini",
      null,
      null,
      null,
      null,
      connOptOut.id,
      undefined,
      { providerSpecificData: { rateLimitOptOut: true } }
    );
    assert.equal(optOutDecision.reason, RateLimitReason.RATE_LIMIT_EXCEEDED);
    assert.ok(
      !optOutDecision.dailyQuotaExhausted,
      "opted-out key must not set dailyQuotaExhausted"
    );
    assert.ok(
      optOutDecision.cooldownMs < 5 * 60 * 1000,
      `opted-out key must get short retryable backoff, got ${optOutDecision.cooldownMs}ms`
    );

    // Unclassified key WITH explicit rateLimitOverrides.rpd=20 -> Pacific-midnight daily lockout
    const overrideDecision = fallback.checkFallbackError(
      429,
      metricless429,
      0,
      model,
      "gemini",
      null,
      null,
      null,
      null,
      connUnclassifiedOverride.id,
      undefined,
      { rateLimitOverrides: { rpd: 20 } }
    );
    assert.equal(overrideDecision.reason, RateLimitReason.QUOTA_EXHAUSTED);
    assert.equal(overrideDecision.dailyQuotaExhausted, true);
    assert.equal(overrideDecision.cooldownMs, expectedPtMs);

    // Unclassified key WITH explicit rateLimitOverrides.tpd=1000 at 1000 daily tokens -> daily lockout
    const connTpdId = "conn-unclassified-tpd";
    tracker.incrementTokenUsage(model, 1_000, connTpdId, fixedNowMs);
    const tpdDecision = fallback.checkFallbackError(
      429,
      metricless429,
      0,
      model,
      "gemini",
      null,
      null,
      null,
      null,
      connTpdId,
      undefined,
      { rateLimitOverrides: { tpd: 1_000 } }
    );
    assert.equal(tpdDecision.reason, RateLimitReason.QUOTA_EXHAUSTED);
    assert.equal(tpdDecision.dailyQuotaExhausted, true);
    assert.equal(tpdDecision.cooldownMs, expectedPtMs);

    // Direct resolveGemini429Fallback check for paid/unclassified vs free-tier
    const stubRetryable = (reason: string) => ({
      shouldFallback: true,
      cooldownMs: 5_000,
      reason,
    });
    const directPaid = selfHeal.resolveGemini429Fallback({
      errorStr: metricless429,
      model,
      connectionId: connPaid.id,
      limitOptions: { tier: "paid" },
      buildRetryableFallback: stubRetryable,
      checkLocalLimit: tracker.checkGeminiPreDispatchLimit,
    });
    assert.ok(directPaid, "paid key boilerplate 429 must return retryable decision");
    assert.equal(directPaid.reason, RateLimitReason.RATE_LIMIT_EXCEEDED);
    assert.ok(!directPaid.dailyQuotaExhausted);

    const directPaidPlain = selfHeal.resolveGemini429Fallback({
      errorStr: "Resource has been exhausted (e.g. check quota).",
      model,
      connectionId: connPaid.id,
      limitOptions: { tier: "paid" },
      buildRetryableFallback: stubRetryable,
      checkLocalLimit: tracker.checkGeminiPreDispatchLimit,
    });
    assert.equal(directPaidPlain, null, "paid key plain 429 falls through to generic retryable");

    const directUnclassified = selfHeal.resolveGemini429Fallback({
      errorStr: metricless429,
      model,
      connectionId: connUnclassified.id,
      buildRetryableFallback: stubRetryable,
      checkLocalLimit: tracker.checkGeminiPreDispatchLimit,
    });
    assert.ok(
      directUnclassified,
      "unclassified key at free-tier RPD cap in auto mode must produce daily decision"
    );
    assert.equal(directUnclassified.reason, RateLimitReason.QUOTA_EXHAUSTED);
    assert.equal(directUnclassified.dailyQuotaExhausted, true);
    assert.equal(directUnclassified.cooldownMs, expectedPtMs);

    const directOptOut = selfHeal.resolveGemini429Fallback({
      errorStr: metricless429,
      model,
      connectionId: connOptOut.id,
      limitOptions: { providerSpecificData: { rateLimitOptOut: true } },
      buildRetryableFallback: stubRetryable,
      checkLocalLimit: tracker.checkGeminiPreDispatchLimit,
    });
    assert.ok(directOptOut, "opted-out key boilerplate 429 must return retryable decision");
    assert.equal(directOptOut.reason, RateLimitReason.RATE_LIMIT_EXCEEDED);
    assert.ok(!directOptOut.dailyQuotaExhausted);

    const directFree = selfHeal.resolveGemini429Fallback({
      errorStr: metricless429,
      model,
      connectionId: connFree.id,
      limitOptions: { tier: "free" },
      buildRetryableFallback: stubRetryable,
      checkLocalLimit: tracker.checkGeminiPreDispatchLimit,
    });
    assert.ok(directFree, "free-tier key at RPD cap must produce daily decision");
    assert.equal(directFree.reason, RateLimitReason.QUOTA_EXHAUSTED);
    assert.equal(directFree.dailyQuotaExhausted, true);
    assert.equal(directFree.cooldownMs, expectedPtMs);

    // End-to-end markAccountUnavailable: threads DB providerSpecificData + rateLimitOverrides
    await auth.markAccountUnavailable(connFree.id, 429, metricless429, "gemini", model);
    const lockFree = fallback.getModelLockoutInfo("gemini", connFree.id, model);
    assert.equal(lockFree?.reason, "quota_exhausted");

    await auth.markAccountUnavailable(connPaid.id, 429, metricless429, "gemini", model);
    const lockPaid = fallback.getModelLockoutInfo("gemini", connPaid.id, model);
    assert.equal(lockPaid?.reason, "rate_limited");
    assert.ok(
      lockPaid && lockPaid.remainingMs < 5 * 60 * 1000,
      `paid key markAccountUnavailable must not impose daily lockout, got ${lockPaid?.remainingMs}ms`
    );

    await auth.markAccountUnavailable(connUnclassified.id, 429, metricless429, "gemini", model);
    const lockUnclassified = fallback.getModelLockoutInfo("gemini", connUnclassified.id, model);
    assert.equal(lockUnclassified?.reason, "quota_exhausted");

    await auth.markAccountUnavailable(connOptOut.id, 429, metricless429, "gemini", model);
    const lockOptOut = fallback.getModelLockoutInfo("gemini", connOptOut.id, model);
    assert.equal(lockOptOut?.reason, "rate_limited");
    assert.ok(
      lockOptOut && lockOptOut.remainingMs < 5 * 60 * 1000,
      `opted-out key markAccountUnavailable must not impose daily lockout, got ${lockOptOut?.remainingMs}ms`
    );

    await auth.markAccountUnavailable(
      connUnclassifiedOverride.id,
      429,
      metricless429,
      "gemini",
      model
    );
    const lockOverride = fallback.getModelLockoutInfo("gemini", connUnclassifiedOverride.id, model);
    assert.equal(lockOverride?.reason, "quota_exhausted");
  } finally {
    tracker.setGeminiFreeTierEnforcementMode(null);
    mockNow.mock.restore();
  }
});
