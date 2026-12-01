import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.APP_LOG_TO_FILE ||= "false";
const originalDataDir = process.env.DATA_DIR;
const createdDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-issue-47-"));
process.env.DATA_DIR = createdDataDir;

const core = await import("../../src/lib/db/core.ts");
core.resetDbInstance();

const providersDb = await import("../../src/lib/db/providers.ts");
const combosDb = await import("../../src/lib/db/combos.ts");
const tracker = await import("../../open-sse/services/geminiRateLimitTracker.ts");
const selfHeal = await import("../../open-sse/services/geminiQuotaSelfHeal.ts");
const fallback = await import("../../open-sse/services/accountFallback.ts");
const { createEmbeddingResponse } = await import("../../src/lib/embeddings/service.ts");
const { saveRequestUsage } = await import("../../src/lib/usage/usageHistory.ts");
const { getConnectionWindowUsageByModel } = await import("../../src/lib/usage/usageStats.ts");
const geminiStoreMod = await import("../../src/lib/quota/geminiRateLimitStore.ts");
const { buildTargetTimeoutRunner } =
  await import("../../open-sse/services/combo/targetTimeoutRunner.ts");
const { createPool, upsertAllocations } = await import("../../src/lib/db/quotaPools.ts");
const { setModelCap } = await import("../../src/lib/db/quotaModelCaps.ts");
const { getQuotaStore } = await import("../../src/lib/quota/storeFactory.ts");
const { getGeminiAiStudioUsage, normalizeGeminiAiStudioModelId } =
  await import("../../open-sse/services/usage/gemini-ai-studio.ts");

function clearDbTables(): void {
  const db = core.getDbInstance();
  db.prepare("DELETE FROM provider_quota_state").run();
  db.prepare("DELETE FROM usage_history").run();
  db.prepare("DELETE FROM provider_connections").run();
  db.prepare("DELETE FROM combos").run();
}

function makeGeminiEmbeddingOkResponse(values = [0.1, 0.2, 0.3], promptTokens = 12): Response {
  return new Response(
    JSON.stringify({
      embedding: { values },
      data: [{ object: "embedding", embedding: values, index: 0 }],
      usage: { prompt_tokens: promptTokens, total_tokens: promptTokens },
    }),
    { status: 200, headers: { "content-type": "application/json" } }
  );
}

function makeOllamaEmbeddingOkResponse(values = [0.9, 0.8, 0.7]): Response {
  return new Response(
    JSON.stringify({
      object: "list",
      data: [{ object: "embedding", embedding: values, index: 0 }],
      model: "nomic-embed-text",
      usage: { prompt_tokens: 5, total_tokens: 5 },
    }),
    { status: 200, headers: { "content-type": "application/json" } }
  );
}

test.beforeEach(() => {
  delete process.env.OMNIROUTE_GEMINI_FREE_TIER_ENFORCEMENT;
  delete process.env.GEMINI_FREE_TIER_ENFORCEMENT;
  delete process.env.OMNIROUTE_GEMINI_TPM_ENFORCEMENT;
  delete process.env.GEMINI_TPM_ENFORCEMENT;
  tracker.setGeminiFreeTierEnforcementMode(null);
  tracker.setGeminiTpmEnforcementEnabled(null);
  fallback.clearAllModelLockouts();
  clearDbTables();
  tracker.resetCounters();
  geminiStoreMod.registerGeminiRateLimitPersistence();
});

test.after(() => {
  delete process.env.OMNIROUTE_GEMINI_FREE_TIER_ENFORCEMENT;
  delete process.env.GEMINI_FREE_TIER_ENFORCEMENT;
  delete process.env.OMNIROUTE_GEMINI_TPM_ENFORCEMENT;
  delete process.env.GEMINI_TPM_ENFORCEMENT;
  tracker.setGeminiFreeTierEnforcementMode(null);
  tracker.setGeminiTpmEnforcementEnabled(null);
  fallback.clearAllModelLockouts();
  tracker.resetCounters();
  core.resetDbInstance();
  if (originalDataDir === undefined) {
    delete process.env.DATA_DIR;
  } else {
    process.env.DATA_DIR = originalDataDir;
  }
  fs.rmSync(createdDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

// ── Defect 1: Upstream 429 sibling Gemini key rotation + markAccountUnavailable options ──

test("Issue #47-1a: unpinned gemini embedding combo rotates past upstream 429 on main-1 to main-2 without hitting Step 2, passing Retry-After/headers/upstreamDetails", async () => {
  const main1 = (await providersDb.createProviderConnection({
    provider: "gemini",
    authType: "apikey",
    name: "main-1",
    apiKey: "AIza-main-1",
    isActive: true,
    priority: 1,
    providerSpecificData: {},
  })) as { id: string };

  const main2 = (await providersDb.createProviderConnection({
    provider: "gemini",
    authType: "apikey",
    name: "main-2",
    apiKey: "AIza-main-2",
    isActive: true,
    priority: 2,
    providerSpecificData: {},
  })) as { id: string };

  const ollamaConn = (await providersDb.createProviderConnection({
    provider: "ollama-local",
    authType: "none",
    name: "ollama-fallback",
    isActive: true,
    priority: 1,
    providerSpecificData: { baseUrl: "http://127.0.0.1:11434/v1" },
  })) as { id: string };

  await combosDb.createCombo({
    name: "gemini-embed-combo-47a",
    strategy: "priority",
    models: [
      { id: "step-1", model: "gemini/gemini-embedding-2", weight: 0 },
      {
        id: "step-2",
        model: "ollama-local/nomic-embed-text",
        connectionId: ollamaConn.id,
        weight: 0,
      },
    ],
    config: { maxRetries: 1, retryDelayMs: 1, disableSessionStickiness: true },
  });

  const originalFetch = globalThis.fetch;
  const attempts: Array<{ url: string; key: string }> = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input);
    const hdrs = new Headers(init.headers as HeadersInit);
    const key = hdrs.get("x-goog-api-key") || hdrs.get("authorization") || "";
    attempts.push({ url, key });

    if (key.includes("AIza-main-1")) {
      return new Response(
        JSON.stringify({
          error: {
            code: 429,
            message: "Resource has been exhausted (e.g. check quota).",
            status: "RESOURCE_EXHAUSTED",
          },
        }),
        {
          status: 429,
          headers: {
            "content-type": "application/json",
            "Retry-After": "45",
          },
        }
      );
    }
    if (key.includes("AIza-main-2")) {
      return makeGeminiEmbeddingOkResponse([0.2, 0.4, 0.6], 15);
    }
    throw new Error(`Unexpected upstream call to ${url} (ollama Step 2 must not be called)`);
  };

  try {
    const res = await createEmbeddingResponse({
      model: "gemini-embed-combo-47a",
      input: "rotate sibling key on upstream 429",
    });
    assert.equal(res.status, 200, "combo must succeed on main-2 without hitting Step 2");
    assert.equal(
      res.headers.get("X-OmniRoute-Selected-Connection-Id"),
      main2.id,
      "selected connection header must point to main-2"
    );
    assert.equal(attempts.length, 2, "must try main-1 then main-2");
    assert.ok(attempts[0].key.includes("AIza-main-1"), "first attempt must be main-1");
    assert.ok(attempts[1].key.includes("AIza-main-2"), "second attempt must be main-2");

    // Verify main-1 was locked with Retry-After: 45s honored via markAccountUnavailable options.headers
    const lock1 = fallback.getModelLockoutInfo("gemini", main1.id, "gemini-embedding-2");
    assert.ok(lock1, "main-1 must have a per-model lockout recorded");
    assert.ok(
      lock1.remainingMs >= 40_000 && lock1.remainingMs <= 50_000,
      `main-1 lockout must honor Retry-After: 45s, got ${lock1.remainingMs}ms`
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Issue #47-1b: unpinned gemini embedding combo exhausts ALL active sibling keys on upstream 429 before failing over to Step 2", async () => {
  const main1 = (await providersDb.createProviderConnection({
    provider: "gemini",
    authType: "apikey",
    name: "main-1",
    apiKey: "AIza-all-1",
    isActive: true,
    priority: 1,
    providerSpecificData: {},
  })) as { id: string };

  const main2 = (await providersDb.createProviderConnection({
    provider: "gemini",
    authType: "apikey",
    name: "main-2",
    apiKey: "AIza-all-2",
    isActive: true,
    priority: 2,
    providerSpecificData: {},
  })) as { id: string };

  const main3 = (await providersDb.createProviderConnection({
    provider: "gemini",
    authType: "apikey",
    name: "main-3",
    apiKey: "AIza-all-3",
    isActive: true,
    priority: 3,
    providerSpecificData: {},
  })) as { id: string };

  const ollamaConn = (await providersDb.createProviderConnection({
    provider: "ollama-local",
    authType: "none",
    name: "ollama-fallback",
    isActive: true,
    priority: 1,
    providerSpecificData: { baseUrl: "http://127.0.0.1:11434/v1" },
  })) as { id: string };

  await combosDb.createCombo({
    name: "gemini-embed-combo-47b",
    strategy: "priority",
    models: [
      { id: "step-1", model: "gemini/gemini-embedding-2", weight: 0 },
      {
        id: "step-2",
        model: "ollama-local/nomic-embed-text",
        connectionId: ollamaConn.id,
        weight: 0,
      },
    ],
    config: { maxRetries: 1, retryDelayMs: 1, disableSessionStickiness: true },
  });

  const originalFetch = globalThis.fetch;
  const triedOrder: string[] = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input);
    const hdrs = new Headers(init.headers as HeadersInit);
    const key = hdrs.get("x-goog-api-key") || hdrs.get("authorization") || "";

    if (url.includes("127.0.0.1:11434")) {
      triedOrder.push("ollama-local");
      return makeOllamaEmbeddingOkResponse();
    }
    if (key.includes("AIza-all-1")) {
      triedOrder.push("main-1");
      return new Response(JSON.stringify({ error: { code: 429, message: "Rate limit" } }), {
        status: 429,
        headers: { "content-type": "application/json", "Retry-After": "30" },
      });
    }
    if (key.includes("AIza-all-2")) {
      triedOrder.push("main-2");
      return new Response(
        JSON.stringify({
          error: {
            code: 429,
            message: "Quota exceeded.",
            details: [
              {
                "@type": "type.googleapis.com/google.rpc.RetryInfo",
                retryDelay: "42s",
              },
            ],
          },
        }),
        { status: 429, headers: { "content-type": "application/json" } }
      );
    }
    if (key.includes("AIza-all-3")) {
      triedOrder.push("main-3");
      return new Response(
        JSON.stringify({
          error: {
            code: 429,
            message: "Quota exceeded.",
            details: [
              {
                "@type": "type.googleapis.com/google.rpc.QuotaFailure",
                violations: [
                  {
                    quotaId: "EmbedContentRequestsPerDayPerProjectPerModel-FreeTier",
                    quotaValue: "1000",
                  },
                ],
              },
            ],
          },
        }),
        { status: 429, headers: { "content-type": "application/json" } }
      );
    }
    throw new Error(`Unexpected fetch URL: ${url}`);
  };

  try {
    const res = await createEmbeddingResponse({
      model: "gemini-embed-combo-47b",
      input: "exhaust all siblings before failover",
    });
    assert.equal(res.status, 200, "must fail over to ollama-local after all 3 gemini keys 429");
    assert.deepEqual(
      triedOrder,
      ["main-1", "main-2", "main-3", "ollama-local"],
      "must try every active sibling gemini key before failing over to Step 2"
    );

    const lock1 = fallback.getModelLockoutInfo("gemini", main1.id, "gemini-embedding-2");
    const lock2 = fallback.getModelLockoutInfo("gemini", main2.id, "gemini-embedding-2");
    const lock3 = fallback.getModelLockoutInfo("gemini", main3.id, "gemini-embedding-2");
    assert.ok(lock1 && lock1.remainingMs >= 25_000, `main-1 must honor 30s Retry-After`);
    assert.ok(lock2 && lock2.remainingMs >= 37_000, `main-2 must honor 42s RetryInfo`);
    assert.ok(lock3, "main-3 must be locked");
    assert.equal(
      lock3.reason,
      "quota_exhausted",
      "main-3 structured daily QuotaFailure must classify as quota_exhausted"
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Issue #47-1c: pinned gemini connectionId does NOT rotate to sibling key on upstream 429", async () => {
  const main1 = (await providersDb.createProviderConnection({
    provider: "gemini",
    authType: "apikey",
    name: "pinned-1",
    apiKey: "AIza-pinned-1",
    isActive: true,
    priority: 1,
  })) as { id: string };

  await providersDb.createProviderConnection({
    provider: "gemini",
    authType: "apikey",
    name: "sibling-2",
    apiKey: "AIza-sibling-2",
    isActive: true,
    priority: 2,
  });

  const originalFetch = globalThis.fetch;
  const keysTried: string[] = [];
  globalThis.fetch = async (_input, init = {}) => {
    const hdrs = new Headers(init.headers as HeadersInit);
    keysTried.push(hdrs.get("x-goog-api-key") || hdrs.get("authorization") || "");
    return new Response(JSON.stringify({ error: { code: 429, message: "Rate limit" } }), {
      status: 429,
      headers: { "content-type": "application/json", "Retry-After": "20" },
    });
  };

  try {
    const res = await createEmbeddingResponse(
      { model: "gemini/gemini-embedding-2", input: "pinned test" },
      { connectionId: main1.id }
    );
    assert.equal(res.status, 429);
    assert.equal(keysTried.length, 1, "pinned connection must not rotate to siblings");
    assert.ok(keysTried[0].includes("AIza-pinned-1"));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// ── Defect 2: Exclude failed 429 rows (success = 0) from usage_history quota counts ──

test("Issue #47-2: getConnectionWindowUsageByModel and seedFromUsageHistory exclude failed (success = 0) 429 rows", async () => {
  const nowMs = Date.parse("2026-11-25T18:00:00.000Z");
  const minuteStartMs = nowMs - 60_000;
  const dayStartMs = tracker.getPacificDayStartMs(nowMs);
  const connId = "conn-usage-47";

  // 2 successful rows (success = 1)
  await saveRequestUsage({
    provider: "gemini",
    connectionId: connId,
    model: "gemini-embedding-2",
    timestamp: new Date(nowMs - 20_000).toISOString(),
    tokens: { input: 300, output: 0 },
    status: "200",
    success: true,
  });
  await saveRequestUsage({
    provider: "gemini",
    connectionId: connId,
    model: "gemini-embedding-2-preview",
    timestamp: new Date(nowMs - 10_000).toISOString(),
    tokens: { input: 200, output: 0 },
    status: "200",
    success: true,
  });

  // 5 failed 429 rows (success = 0), including an earlier timestamp in the minute window
  for (let i = 0; i < 5; i++) {
    await saveRequestUsage({
      provider: "gemini",
      connectionId: connId,
      model: "gemini-embedding-2",
      timestamp: new Date(nowMs - 50_000 + i * 1_000).toISOString(),
      tokens: { input: 9_999, output: 0 },
      status: "429",
      success: false,
      errorCode: "429",
    });
  }

  // (a) getConnectionWindowUsageByModel must count ONLY success = 1 rows
  const rows = getConnectionWindowUsageByModel("gemini", connId, {
    minuteStartMs,
    dayStartMs,
    nowMs,
  });
  const gaRow = rows.find((r) => r.model === "gemini-embedding-2");
  const previewRow = rows.find((r) => r.model === "gemini-embedding-2-preview");
  assert.ok(gaRow, "expected row for gemini-embedding-2");
  assert.equal(gaRow.rpmRequests, 1, "failed 429 rows must not inflate rpmRequests");
  assert.equal(gaRow.rpdRequests, 1, "failed 429 rows must not inflate rpdRequests");
  assert.equal(gaRow.tpmTokens, 300, "failed 429 rows must not inflate tpmTokens");
  assert.equal(
    gaRow.oldestRpmTimestampMs,
    nowMs - 20_000,
    "failed 429 rows must not pull oldestRpmTimestampMs earlier"
  );
  assert.equal(
    gaRow.oldestTpmTimestampMs,
    nowMs - 20_000,
    "failed 429 rows must not pull oldestTpmTimestampMs earlier"
  );
  assert.ok(previewRow, "expected row for gemini-embedding-2-preview");
  assert.equal(previewRow.rpmRequests, 1);
  assert.equal(previewRow.tpmTokens, 200);

  // (b) seedFromUsageHistory (cold start after wiping in-memory maps) must exclude success = 0
  // AND unify gemini-embedding-2 + gemini-embedding-2-preview under canonicalKey
  tracker.resetInMemoryCountersOnly();
  assert.equal(
    tracker.getDailyRequestCount("gemini-embedding-2", connId, nowMs),
    2,
    "cold-start RPD must count only the 2 successful rows (GA + preview unified)"
  );
  assert.equal(
    tracker.getMinuteRequestCount("gemini-embedding-2", connId, nowMs),
    2,
    "cold-start RPM must exclude all 5 failed 429 rows"
  );
  assert.equal(
    tracker.getMinuteTokenCount("gemini-embedding-2", connId, nowMs),
    500,
    "cold-start TPM must exclude tokens from failed 429 rows"
  );
});

// ── Defect 3: Unclassified-key auto enforcement, Issue #44 opt-out, canonicalKey, persistCounterDelta ──

test("Issue #47-3a: unclassified keys enforce static free-tier caps in auto mode, while paid and explicit opt-out keys stay exempt", () => {
  const model = "gemini-2.5-flash"; // static: RPM=5, RPD=20, TPM=250000
  const fixedNowMs = Date.parse("2026-07-15T23:00:00.000Z");

  // Unclassified key (empty providerSpecificData) resolves to tier "unknown"
  assert.equal(tracker.resolveGeminiKeyTier({ providerSpecificData: {} }), "unknown");
  assert.equal(
    tracker.shouldApplyStaticFreeTierLimits({ providerSpecificData: {} }),
    true,
    "unclassified keys must enforce static free-tier caps in default auto mode"
  );
  assert.deepEqual(
    tracker.getEffectiveModelLimits(model, {
      connectionId: "conn-unclassified-47",
      providerSpecificData: {},
      nowMs: fixedNowMs,
    }),
    { rpm: 5, rpd: 20, tpm: 250_000, tpd: 0 }
  );

  // Exhaust unclassified key locally -> pre-dispatch gate rejects
  for (let i = 0; i < 5; i++) {
    tracker.incrementRequestCount(model, "conn-unclassified-47", fixedNowMs);
  }
  const blocked = tracker.checkGeminiPreDispatchLimit(model, {
    connectionId: "conn-unclassified-47",
    providerSpecificData: {},
    nowMs: fixedNowMs,
  });
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.errorCode, "GEMINI_RPM_EXHAUSTED");

  // Explicit opt-out via rateLimitOptOut: true -> bypasses static free-tier AND rateLimitOverrides
  const optOutPsd = { rateLimitOptOut: true };
  assert.equal(tracker.shouldApplyStaticFreeTierLimits({ providerSpecificData: optOutPsd }), false);
  assert.deepEqual(
    tracker.getEffectiveModelLimits(model, {
      connectionId: "conn-optout-1",
      providerSpecificData: { tier: "free", rateLimitOptOut: true },
      rateLimitOverrides: { rpm: 1, rpd: 1 },
      nowMs: fixedNowMs,
    }),
    { rpm: 0, rpd: 0, tpm: 0, tpd: 0 },
    "rateLimitOptOut: true must win over tier:free and rateLimitOverrides"
  );

  for (let i = 0; i < 25; i++) {
    tracker.incrementRequestCount(model, "conn-optout-1", fixedNowMs);
  }
  assert.equal(
    tracker.checkGeminiPreDispatchLimit(model, {
      connectionId: "conn-optout-1",
      providerSpecificData: optOutPsd,
      rateLimitOverrides: { rpd: 1 },
      nowMs: fixedNowMs,
    }).allowed,
    true,
    "opted-out connection at 0 headroom must still pass pre-dispatch"
  );

  // Explicit opt-out via enforceRateLimits: false -> also bypasses static free-tier & overrides
  const optOutFlag = { enforceRateLimits: false };
  assert.equal(
    tracker.shouldApplyStaticFreeTierLimits({ providerSpecificData: optOutFlag }),
    false
  );
  assert.equal(
    tracker.checkGeminiPreDispatchLimit(model, {
      connectionId: "conn-optout-1",
      providerSpecificData: optOutFlag,
      nowMs: fixedNowMs,
    }).allowed,
    true
  );

  // Opted-out key receiving a metric-less 429 never produces locally-inferred daily lockout
  const optOut429 = selfHeal.resolveGemini429Fallback({
    errorStr: "You exceeded your current quota, please check your plan and billing details.",
    model,
    connectionId: "conn-optout-1",
    limitOptions: { providerSpecificData: optOutPsd, nowMs: fixedNowMs },
    buildRetryableFallback: (reason) => ({
      shouldFallback: true,
      cooldownMs: 5_000,
      reason,
    }),
    checkLocalLimit: tracker.checkGeminiPreDispatchLimit,
  });
  assert.ok(optOut429);
  assert.ok(!optOut429.dailyQuotaExhausted, "opted-out key must never trigger daily lockout");

  // Explicit paid key remains exempt from static free-tier limits
  assert.equal(
    tracker.shouldApplyStaticFreeTierLimits({ providerSpecificData: { tier: "paid" } }),
    false
  );
  assert.equal(
    tracker.shouldApplyStaticFreeTierLimits({ providerSpecificData: { freeTier: false } }),
    false
  );
  assert.equal(
    tracker.shouldApplyStaticFreeTierLimits({
      providerSpecificData: { enforceFreeTierLimits: false },
    }),
    false
  );

  // Global mode "off" still disables static free-tier caps for unclassified keys
  tracker.setGeminiFreeTierEnforcementMode("off");
  assert.equal(tracker.shouldApplyStaticFreeTierLimits({ providerSpecificData: {} }), false);
});

test("Issue #47-3b: makeCounterKey aligns canonicalKey so GA and -preview/-latest variants share one counter", () => {
  const connId = "conn-canonical-47";
  const nowMs = Date.parse("2026-11-25T18:00:00.000Z");

  // gemini-embedding-2 and gemini-embedding-2-preview share one counter
  tracker.incrementRequestCount("gemini-embedding-2", connId, nowMs);
  tracker.incrementRequestCount("gemini-embedding-2-preview", connId, nowMs);
  tracker.incrementRequestCount("gemini/gemini-embedding-2-preview", connId, nowMs);
  tracker.incrementTokenUsage("gemini-embedding-2-preview", 1_500, connId, nowMs);
  tracker.incrementTokenUsage("gemini-embedding-2", 500, connId, nowMs);

  assert.equal(
    tracker.getDailyRequestCount("gemini-embedding-2", connId, nowMs),
    3,
    "GA and -preview embedding RPD counters must be unified"
  );
  assert.equal(
    tracker.getDailyRequestCount("gemini-embedding-2-preview", connId, nowMs),
    3,
    "-preview lookup must read the shared canonical RPD counter"
  );
  assert.equal(tracker.getMinuteRequestCount("gemini-embedding-2", connId, nowMs), 3);
  assert.equal(tracker.getMinuteRequestCount("gemini-embedding-2-preview", connId, nowMs), 3);
  assert.equal(tracker.getMinuteTokenCount("gemini-embedding-2", connId, nowMs), 2_000);
  assert.equal(tracker.getMinuteTokenCount("gemini-embedding-2-preview", connId, nowMs), 2_000);

  // gemini-2.5-flash-tts and gemini-2.5-flash-preview-tts share one counter
  tracker.incrementRequestCount("gemini-2.5-flash-preview-tts", connId, nowMs);
  tracker.incrementRequestCount("gemini-2.5-flash-tts", connId, nowMs);
  assert.equal(tracker.getMinuteRequestCount("gemini-2.5-flash-tts", connId, nowMs), 2);
  assert.equal(tracker.getMinuteRequestCount("gemini-2.5-flash-preview-tts", connId, nowMs), 2);

  // gemini-3.5-flash-lite, -preview, -latest share one counter
  tracker.incrementRequestCount("gemini-3.5-flash-lite", connId, nowMs);
  tracker.incrementRequestCount("gemini-3.5-flash-lite-preview", connId, nowMs);
  tracker.incrementRequestCount("gemini-3.5-flash-lite-latest", connId, nowMs);
  assert.equal(tracker.getDailyRequestCount("gemini-3.5-flash-lite", connId, nowMs), 3);
  assert.equal(tracker.getDailyRequestCount("gemini-3.5-flash-lite-preview", connId, nowMs), 3);
  assert.equal(tracker.getDailyRequestCount("gemini-3.5-flash-lite-latest", connId, nowMs), 3);
});

test("Issue #47-3c: persistCounterDelta forwards rateLimitOverrides and credentials to getEffectiveModelLimits", () => {
  const connId = "conn-persist-opts-47";
  const nowMs = Date.parse("2026-11-25T18:00:00.000Z");

  // Reserve with explicit rateLimitOverrides -> provider_quota_state rpd token_limit must record override (777), not static (1000)
  const res = tracker.reserveGeminiPreDispatchLimit("gemini-embedding-2", {
    connectionId: connId,
    rateLimitOverrides: { rpd: 777, tpd: 99_999 },
    nowMs,
  });
  assert.equal(res.allowed, true);

  tracker.incrementTokenUsage("gemini-embedding-2", 250, connId, nowMs, {
    rateLimitOverrides: { rpd: 777, tpd: 99_999 },
  });

  const db = core.getDbInstance();
  const rpdRow = db
    .prepare(
      "SELECT token_limit, tokens_used FROM provider_quota_state WHERE connection_id = ? AND model = ?"
    )
    .get(connId, "gemini:gemini-embedding-2:rpd") as
    { token_limit: number; tokens_used: number } | undefined;
  const tpdRow = db
    .prepare(
      "SELECT token_limit, tokens_used FROM provider_quota_state WHERE connection_id = ? AND model = ?"
    )
    .get(connId, "gemini:gemini-embedding-2:tpd") as
    { token_limit: number; tokens_used: number } | undefined;

  assert.ok(rpdRow, "expected persisted RPD row");
  assert.equal(
    rpdRow.token_limit,
    777,
    "persistCounterDelta must forward rateLimitOverrides.rpd into persisted token_limit"
  );
  assert.ok(tpdRow, "expected persisted TPD row");
  assert.equal(
    tpdRow.token_limit,
    99_999,
    "persistCounterDelta must forward rateLimitOverrides.tpd into persisted token_limit"
  );

  // Paid key without overrides -> persisted limits.rpd is 0 (not static free-tier 1000)
  const observedLimits: Array<tracker.GeminiEffectiveRateLimits> = [];
  tracker.setGeminiCounterPersistenceAdapter({
    loadCounters: () => null,
    persistDelta: (params) => {
      observedLimits.push(params.limits);
    },
  });

  tracker.incrementDailyRequestCount("gemini-embedding-2", "conn-paid-persist", nowMs, {
    credentials: { tier: "paid" },
  });
  tracker.incrementMinuteRequestCount("gemini-embedding-2", "conn-paid-persist", nowMs, {
    credentials: { tier: "paid" },
  });
  assert.equal(observedLimits.length, 2);
  assert.deepEqual(observedLimits[0], { rpm: 0, rpd: 0, tpm: 0, tpd: 0 });
  assert.deepEqual(observedLimits[1], { rpm: 0, rpd: 0, tpm: 0, tpd: 0 });
});

// ── R1 review regressions ──

async function seedGeminiSiblings(prefix: string): Promise<[{ id: string }, { id: string }]> {
  const created: Array<{ id: string }> = [];
  for (const n of [1, 2]) {
    created.push(
      (await providersDb.createProviderConnection({
        provider: "gemini",
        authType: "apikey",
        name: `${prefix}-${n}`,
        apiKey: `AIza-${prefix}-${n}`,
        isActive: true,
        priority: n,
        providerSpecificData: {},
      })) as { id: string }
    );
  }
  return [created[0], created[1]];
}

test("Issue #47-R1a: fast upstream 429 on main-1 keeps the combo startup deadline armed for a hanging main-2", async () => {
  const [, main2] = await seedGeminiSiblings("deadline");
  const originalFetch = globalThis.fetch;
  const keysTried: string[] = [];
  const pendingRejects: Array<(err: Error) => void> = [];
  globalThis.fetch = async (_input, init = {}) => {
    const key = new Headers(init.headers as HeadersInit).get("x-goog-api-key") || "";
    keysTried.push(key);
    if (key.includes("deadline-1")) {
      return new Response(JSON.stringify({ error: { code: 429, message: "Rate limit" } }), {
        status: 429,
        headers: { "content-type": "application/json", "Retry-After": "30" },
      });
    }
    // main-2 stalls before response headers until its signal aborts.
    return new Promise<Response>((_resolve, reject) => {
      const signal = init.signal;
      pendingRejects.push(reject);
      if (signal?.aborted) reject(signal.reason);
      signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  };

  const noop = () => {};
  const runTarget = buildTargetTimeoutRunner({
    handleSingleModel: (b, _modelStr, target) =>
      createEmbeddingResponse(b as { model: string; input: string }, {
        signal: target?.modelAbortSignal ?? null,
      }),
    comboTargetTimeoutMs: 500,
    log: { info: noop, warn: noop, error: noop, debug: noop },
  });
  let guardTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    const outcome = await Promise.race([
      runTarget({ model: "gemini/gemini-embedding-2", input: "deadline" }, "gemini-embedding-2"),
      new Promise<"hung">((resolve) => {
        guardTimer = setTimeout(() => resolve("hung"), 3_000);
      }),
    ]);
    assert.notEqual(outcome, "hung", "startup deadline must still fire after a fast 429");
    const res = outcome as Response;
    assert.equal(res.status, 504);
    assert.equal((await res.json()).error?.code, "combo_target_timeout");
    assert.equal(res.headers.get("X-OmniRoute-Selected-Connection-Id"), main2.id);
    assert.equal(keysTried.length, 2, "must rotate from main-1 to main-2 before timing out");
  } finally {
    clearTimeout(guardTimer);
    for (const reject of pendingRejects) reject(new Error("test cleanup"));
    globalThis.fetch = originalFetch;
  }
});

test("Issue #47-R1b: local quota-share 429 on main-1 does NOT rotate to a sibling outside the pool", async () => {
  const [main1] = await seedGeminiSiblings("pool");
  const apiKeyId = "issue-47-quota-share-key";
  const pool = createPool({ connectionId: main1.id, name: "Issue 47 Gemini Pool" });
  upsertAllocations(pool.id, [{ apiKeyId, weight: 100, policy: "hard" }]);
  const model = "gemini-embedding-2";
  setModelCap({ poolId: pool.id, apiKeyId, model, capValue: 1, capUnit: "requests" });
  const store = await getQuotaStore();
  const modelDimKey = { poolId: `${pool.id}:model:${model}`, unit: "requests", window: "hourly" };
  await store.consume(apiKeyId, modelDimKey as Parameters<typeof store.consume>[1], 1);

  const originalFetch = globalThis.fetch;
  const keysTried: string[] = [];
  globalThis.fetch = async (_input, init = {}) => {
    keysTried.push(new Headers(init.headers as HeadersInit).get("x-goog-api-key") || "");
    return makeGeminiEmbeddingOkResponse();
  };
  try {
    const res = await createEmbeddingResponse(
      { model: `gemini/${model}`, input: "quota share block" },
      { apiKeyId, apiKeyName: "issue-47-key" }
    );
    assert.equal(res.status, 429, "local quota-share block must surface as 429");
    assert.equal(res.headers.get("X-OmniRoute-Selected-Connection-Id"), main1.id);
    assert.deepEqual(keysTried, [], "must not rotate to main-2 and bypass the pool cap");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Issue #47-R1c: hydration folds active legacy alias counter rows into the canonical key (no usage_history)", () => {
  const connId = "conn-legacy-alias-47";
  const nowMs = Date.parse("2026-11-25T18:00:00.000Z");
  const dayStartMs = tracker.getPacificDayStartMs(nowMs);
  const dayResetMs = tracker.getNextPacificMidnightMs(nowMs);
  const sampleTs = nowMs - 30_000;
  const sampleSec = Math.floor(sampleTs / 1_000);
  const db = core.getDbInstance();
  const insert = db.prepare(
    `INSERT INTO provider_quota_state
     (connection_id, model, tokens_used, token_limit, window_start, window_reset, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  );
  const updatedAt = new Date(nowMs).toISOString();
  const tts = "gemini-2.5-flash-preview-tts";
  const rows: Array<[string, number, number, number]> = [
    [`gemini:${tts}:rpd`, 3, dayStartMs, dayResetMs],
    [`gemini:${tts}:rpm:s:${sampleSec}`, 2, sampleTs, sampleTs + 60_000],
    [`gemini:${tts}:tpm:s:${sampleSec}`, 400, sampleTs, sampleTs + 60_000],
    // Expired alias sample: dropped, never counted.
    [`gemini:${tts}:rpm:s:${sampleSec - 120}`, 9, sampleTs - 120_000, sampleTs - 60_000],
    // Canonical row already holding post-upgrade traffic: summed with the alias row.
    ["gemini:gemini-2.5-flash-tts:rpd", 1, dayStartMs, dayResetMs],
    // Unrelated model's rows are left alone.
    ["gemini:gemini-2.5-flash:rpd", 7, dayStartMs, dayResetMs],
  ];
  for (const [model, used, start, reset] of rows) {
    insert.run(connId, model, used, 0, start, reset, updatedAt);
  }

  tracker.resetInMemoryCountersOnly();
  assert.equal(tracker.getDailyRequestCount("gemini-2.5-flash-tts", connId, nowMs), 4);
  assert.equal(tracker.getMinuteRequestCount("gemini-2.5-flash-tts", connId, nowMs), 2);
  assert.equal(tracker.getMinuteTokenCount("gemini-2.5-flash-tts", connId, nowMs), 400);

  const remaining = db
    .prepare("SELECT model, tokens_used FROM provider_quota_state WHERE connection_id = ?")
    .all(connId) as Array<{ model: string; tokens_used: number }>;
  assert.ok(
    remaining.every((r) => !r.model.includes(tts)),
    "legacy alias rows must be removed after folding"
  );
  const byModel = new Map(remaining.map((r) => [r.model, r.tokens_used]));
  assert.equal(byModel.get("gemini:gemini-2.5-flash-tts:rpd"), 4);
  assert.equal(byModel.get(`gemini:gemini-2.5-flash-tts:rpm:s:${sampleSec}`), 2);
  assert.equal(byModel.get("gemini:gemini-2.5-flash:rpd"), 7);

  // A second cold start must not count the folded alias rows twice.
  tracker.resetInMemoryCountersOnly();
  assert.equal(tracker.getDailyRequestCount("gemini-2.5-flash-preview-tts", connId, nowMs), 4);
  assert.equal(tracker.getMinuteRequestCount("gemini-2.5-flash-tts", connId, nowMs), 2);
});

test("Issue #47-R1d: Provider Limits aggregates GA/-preview embedding and -preview-tts aliases into the enforcement bucket", async () => {
  assert.equal(normalizeGeminiAiStudioModelId("gemini-embedding-2-preview"), "gemini-embedding-2");
  assert.equal(
    normalizeGeminiAiStudioModelId("gemini/gemini-2.5-flash-preview-tts"),
    "gemini-2.5-flash-tts"
  );
  for (const alias of ["gemini-embedding-2-preview", "gemini-2.5-flash-preview-tts"]) {
    assert.equal(normalizeGeminiAiStudioModelId(alias), tracker.resolveCanonicalModelKey(alias));
  }

  const connId = "conn-provider-limits-47";
  const nowMs = Date.parse("2026-11-25T18:00:00.000Z");
  const models = [
    "gemini-embedding-2",
    "gemini-embedding-2",
    "gemini-embedding-2-preview",
    "gemini-embedding-2-preview",
    "gemini-embedding-2-preview",
    "gemini-2.5-flash-preview-tts",
  ];
  for (const [i, model] of models.entries()) {
    await saveRequestUsage({
      provider: "gemini",
      connectionId: connId,
      model,
      timestamp: new Date(nowMs - 10_000 - i * 1_000).toISOString(),
      tokens: { input: 100, output: 0 },
      status: "200",
      success: true,
    });
  }

  const usage = await getGeminiAiStudioUsage(connId, null, { nowMs });
  const modelQuotas = usage.modelQuotas ?? {};
  assert.ok(!("gemini-embedding-2-preview" in modelQuotas), "-preview must not get its own card");
  assert.ok(!("gemini-2.5-flash-preview-tts" in modelQuotas));
  assert.equal(modelQuotas["gemini-embedding-2"]?.rpm.used, 5);
  assert.equal(modelQuotas["gemini-embedding-2"]?.rpd.used, 5);
  assert.equal(modelQuotas["gemini-embedding-2"]?.tpm.used, 500);
  assert.equal(modelQuotas["gemini-2.5-flash-tts"]?.rpm.used, 1);
});
