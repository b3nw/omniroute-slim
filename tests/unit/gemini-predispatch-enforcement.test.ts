import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.APP_LOG_TO_FILE ||= "false";
const originalDataDir = process.env.DATA_DIR;
const createdDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-gemini-phase-c-"));
process.env.DATA_DIR = createdDataDir;

const core = await import("../../src/lib/db/core.ts");
core.resetDbInstance();

const tracker = await import("../../open-sse/services/geminiRateLimitTracker.ts");
const { handleChatCore } = await import("../../open-sse/handlers/chatCore.ts");
const { handleEmbedding } = await import("../../open-sse/handlers/embeddings.ts");
const { handleAudioSpeech } = await import("../../open-sse/handlers/audioSpeech.ts");
const providersDb = await import("../../src/lib/db/providers.ts");
const auth = await import("../../src/sse/services/auth.ts");
const { saveRequestUsage } = await import("../../src/lib/usage/usageHistory.ts");
const { handleChat } = await import("../../src/sse/handlers/chat.ts");
const { createEmbeddingResponse } = await import("../../src/lib/embeddings/service.ts");
const { POST: audioSpeechPost } = await import("../../src/app/api/v1/audio/speech/route.ts");
const { handleComboChat } = await import("../../open-sse/services/combo.ts");
const { drainErrorResponse } = await import("../../open-sse/services/combo/validateQuality.ts");
const { getTrustedGeminiPreDispatchResponse } =
  await import("../../open-sse/services/geminiQuotaSelfHeal.ts");
const fallback = await import("../../open-sse/services/accountFallback.ts");
const { buildGeminiEnvCredentials } = await import("../../src/lib/providers/gemini.ts");
const { setPayloadRulesConfig, resetPayloadRulesConfigForTests } =
  await import("../../open-sse/services/payloadRules.ts");
const { DefaultExecutor } = await import("../../open-sse/executors/default.ts");

// Register SQLite persistence bridge (Phase C(b))
const geminiStoreMod = await import("../../src/lib/quota/geminiRateLimitStore.ts").catch(
  () => null
);

const silentLog = { debug() {}, info() {}, warn() {}, error() {} };

function clearDbTables(): void {
  const db = core.getDbInstance();
  db.prepare("DELETE FROM provider_quota_state").run();
  db.prepare("DELETE FROM usage_history").run();
  db.prepare("DELETE FROM provider_connections").run();
}

function buildGeminiChatOptions(
  overrides: {
    connectionId?: string;
    model?: string;
    apiKey?: string;
    stream?: boolean;
    tier?: string | null;
    freeTier?: boolean | null;
    rateLimitOverrides?: Record<string, number> | null;
  } = {}
) {
  const model = overrides.model ?? "gemini-2.5-flash";
  const stream = overrides.stream ?? false;
  const body = {
    model,
    messages: [{ role: "user", content: "hello" }],
    stream,
  };
  const providerSpecificData: Record<string, unknown> = {
    forceStream: false,
    baseUrl: "https://gemini-phase-c.example.test/v1beta/models",
  };
  if (overrides.tier !== undefined) {
    if (overrides.tier !== null) providerSpecificData.tier = overrides.tier;
  } else if (overrides.freeTier !== undefined) {
    if (overrides.freeTier !== null) providerSpecificData.freeTier = overrides.freeTier;
  } else {
    // Default test fixture models an explicitly classified free-tier AI Studio key
    // unless the test explicitly passes tier: null / "paid" / freeTier: false.
    providerSpecificData.tier = "free";
  }
  return {
    body,
    modelInfo: { provider: "gemini", model, extendedContext: false },
    credentials: {
      apiKey: overrides.apiKey ?? "AIza-phase-c-test",
      connectionId: overrides.connectionId,
      rateLimitOverrides: overrides.rateLimitOverrides ?? null,
      providerSpecificData,
    },
    connectionId: overrides.connectionId,
    clientRawRequest: {
      endpoint: "/v1/chat/completions",
      body,
      headers: new Headers({ accept: stream ? "text/event-stream" : "application/json" }),
    },
    userAgent: "unit-test",
    log: silentLog,
  };
}

function makeGeminiOkResponse(promptTokens = 100): Response {
  return new Response(
    JSON.stringify({
      candidates: [{ content: { parts: [{ text: "ok" }] }, finishReason: "STOP" }],
      usageMetadata: {
        promptTokenCount: promptTokens,
        candidatesTokenCount: 10,
        totalTokenCount: promptTokens + 10,
      },
    }),
    { status: 200, headers: { "content-type": "application/json" } }
  );
}

test.beforeEach(() => {
  delete process.env.OMNIROUTE_GEMINI_TPM_ENFORCEMENT;
  delete process.env.GEMINI_TPM_ENFORCEMENT;
  delete process.env.OMNIROUTE_GEMINI_FREE_TIER_ENFORCEMENT;
  delete process.env.GEMINI_FREE_TIER_ENFORCEMENT;
  delete process.env.OMNIROUTE_GEMINI_ENV_KEY_TIER;
  delete process.env.GEMINI_API_KEY_TIER;
  delete process.env.GEMINI_API_KEY;
  delete process.env.GOOGLE_API_KEY;
  if (typeof tracker.setGeminiTpmEnforcementEnabled === "function") {
    (tracker.setGeminiTpmEnforcementEnabled as (v: boolean | null) => void)(null);
  }
  if (typeof tracker.setGeminiFreeTierEnforcementMode === "function") {
    tracker.setGeminiFreeTierEnforcementMode(null);
  }
  resetPayloadRulesConfigForTests();
  fallback.clearAllModelLockouts();
  clearDbTables();
  tracker.resetCounters();
  if (geminiStoreMod && typeof geminiStoreMod.registerGeminiRateLimitPersistence === "function") {
    geminiStoreMod.registerGeminiRateLimitPersistence();
  }
});

test.after(() => {
  delete process.env.OMNIROUTE_GEMINI_TPM_ENFORCEMENT;
  delete process.env.GEMINI_TPM_ENFORCEMENT;
  delete process.env.OMNIROUTE_GEMINI_FREE_TIER_ENFORCEMENT;
  delete process.env.GEMINI_FREE_TIER_ENFORCEMENT;
  delete process.env.OMNIROUTE_GEMINI_ENV_KEY_TIER;
  delete process.env.GEMINI_API_KEY_TIER;
  delete process.env.GEMINI_API_KEY;
  delete process.env.GOOGLE_API_KEY;
  resetPayloadRulesConfigForTests();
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

// ── Phase C(a): Per-(connectionId, model) isolation ──────────────────────────

test("C(a): tracker counters isolate RPM, TPM, RPD, and TPD strictly by (connectionId, model)", () => {
  // Exhaust key-a on gemini-2.5-flash (RPM=5, RPD=20, TPM=250000)
  for (let i = 0; i < 20; i++) {
    (tracker.incrementRequestCount as (m: string, c?: string) => void)(
      "gemini-2.5-flash",
      "conn-a"
    );
  }
  (tracker.incrementTokenUsage as (m: string, t: number, c?: string) => void)(
    "gemini-2.5-flash",
    250_000,
    "conn-a"
  );

  assert.equal(
    (tracker.getDailyRequestCount as (m: string, c?: string) => number)(
      "gemini-2.5-flash",
      "conn-a"
    ),
    20
  );
  assert.equal(
    (tracker.getMinuteRequestCount as (m: string, c?: string) => number)(
      "gemini-2.5-flash",
      "conn-a"
    ),
    20
  );
  assert.equal(
    (tracker.getMinuteTokenCount as (m: string, c?: string) => number)(
      "gemini-2.5-flash",
      "conn-a"
    ),
    250_000
  );
  assert.equal(
    (tracker.isRpmExhausted as (m: string, c?: string) => boolean)("gemini-2.5-flash", "conn-a"),
    true
  );
  assert.equal(
    (tracker.isTpmExhausted as (m: string, c?: string) => boolean)("gemini-2.5-flash", "conn-a"),
    true
  );
  assert.equal(
    (tracker.isRpdExhausted as (m: string, c?: string) => boolean)("gemini-2.5-flash", "conn-a"),
    true
  );

  // Key B must be completely unaffected (0 usage, not exhausted)
  assert.equal(
    (tracker.getDailyRequestCount as (m: string, c?: string) => number)(
      "gemini-2.5-flash",
      "conn-b"
    ),
    0
  );
  assert.equal(
    (tracker.getMinuteRequestCount as (m: string, c?: string) => number)(
      "gemini-2.5-flash",
      "conn-b"
    ),
    0
  );
  assert.equal(
    (tracker.getMinuteTokenCount as (m: string, c?: string) => number)(
      "gemini-2.5-flash",
      "conn-b"
    ),
    0
  );
  assert.equal(
    (tracker.isRpmExhausted as (m: string, c?: string) => boolean)("gemini-2.5-flash", "conn-b"),
    false
  );
  assert.equal(
    (tracker.isTpmExhausted as (m: string, c?: string) => boolean)("gemini-2.5-flash", "conn-b"),
    false
  );
  assert.equal(
    (tracker.isRpdExhausted as (m: string, c?: string) => boolean)("gemini-2.5-flash", "conn-b"),
    false
  );

  // Default (omitted connectionId) is also isolated from conn-a
  assert.equal(tracker.getDailyRequestCount("gemini-2.5-flash"), 0);
  assert.equal(tracker.isRpdExhausted("gemini-2.5-flash"), false);
});

test("C(a): handleChatCore exhausting Key A never blocks Key B on the same model", async () => {
  // Exhaust Key A RPM (5 requests for gemini-2.5-flash)
  for (let i = 0; i < 5; i++) {
    (tracker.incrementRequestCount as (m: string, c?: string) => void)(
      "gemini-2.5-flash",
      "conn-a"
    );
  }

  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = async () => {
    fetchCalls += 1;
    return makeGeminiOkResponse(50);
  };

  try {
    // Key A is rejected locally with 429 before fetch
    const resA = await handleChatCore(buildGeminiChatOptions({ connectionId: "conn-a" }));
    assert.equal(fetchCalls, 0);
    assert.equal(resA.success, false);
    assert.equal(resA.status, 429);
    assert.equal(resA.errorCode, "GEMINI_RPM_EXHAUSTED");

    // Key B dispatches upstream and succeeds
    const resB = await handleChatCore(buildGeminiChatOptions({ connectionId: "conn-b" }));
    assert.equal(fetchCalls, 1);
    assert.equal(resB.success, true);
    assert.equal(resB.response?.status, 200);
    await resB.response?.text();

    // Key B's request + tokens are attributed to conn-b, not conn-a
    assert.equal(
      (tracker.getMinuteRequestCount as (m: string, c?: string) => number)(
        "gemini-2.5-flash",
        "conn-b"
      ),
      1
    );
    assert.equal(
      (tracker.getMinuteTokenCount as (m: string, c?: string) => number)(
        "gemini-2.5-flash",
        "conn-b"
      ),
      50
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// ── Phase C(b): SQLite persistence + usage_history seeding on restart ────────

test("C(b): counters persist to provider_quota_state and survive simulated process restart", () => {
  assert.ok(geminiStoreMod, "src/lib/quota/geminiRateLimitStore.ts must exist");
  assert.equal(
    typeof (tracker as Record<string, unknown>).resetInMemoryCountersOnly,
    "function",
    "resetInMemoryCountersOnly must be exported to simulate restart"
  );

  for (let i = 0; i < 5; i++) {
    (tracker.incrementRequestCount as (m: string, c?: string) => void)(
      "gemini-2.5-flash",
      "conn-restart"
    );
  }
  (tracker.incrementTokenUsage as (m: string, t: number, c?: string) => void)(
    "gemini-2.5-flash",
    12_345,
    "conn-restart"
  );

  // Verify SQLite rows exist in provider_quota_state
  const db = core.getDbInstance();
  const rows = db
    .prepare("SELECT model, tokens_used FROM provider_quota_state WHERE connection_id = ?")
    .all("conn-restart") as Array<{ model: string; tokens_used: number }>;
  assert.ok(rows.length >= 2, `expected persisted provider_quota_state rows, got ${rows.length}`);

  // Simulate process restart: wipe in-memory maps while keeping SQLite intact
  (tracker as unknown as { resetInMemoryCountersOnly: () => void }).resetInMemoryCountersOnly();

  // Counts must hydrate back from SQLite seamlessly
  assert.equal(
    (tracker.getDailyRequestCount as (m: string, c?: string) => number)(
      "gemini-2.5-flash",
      "conn-restart"
    ),
    5
  );
  assert.equal(
    (tracker.getMinuteRequestCount as (m: string, c?: string) => number)(
      "gemini-2.5-flash",
      "conn-restart"
    ),
    5
  );
  assert.equal(
    (tracker.getMinuteTokenCount as (m: string, c?: string) => number)(
      "gemini-2.5-flash",
      "conn-restart"
    ),
    12_345
  );
  assert.equal(
    (tracker.isRpmExhausted as (m: string, c?: string) => boolean)(
      "gemini-2.5-flash",
      "conn-restart"
    ),
    true
  );

  // Further increments after restart accumulate on top of hydrated totals
  (tracker.incrementRequestCount as (m: string, c?: string) => void)(
    "gemini-2.5-flash",
    "conn-restart"
  );
  assert.equal(
    (tracker.getDailyRequestCount as (m: string, c?: string) => number)(
      "gemini-2.5-flash",
      "conn-restart"
    ),
    6
  );
});

test("C(b): cold start seeds missing provider_quota_state rows from usage_history", async () => {
  assert.ok(geminiStoreMod, "src/lib/quota/geminiRateLimitStore.ts must exist");
  const now = Date.now();

  // Populate usage_history ONLY (provider_quota_state is empty)
  for (let i = 0; i < 4; i++) {
    await saveRequestUsage({
      provider: "gemini",
      connectionId: "conn-seeded",
      model: i % 2 === 0 ? "gemini-2.5-flash" : "gemini/gemini-2.5-flash",
      timestamp: new Date(now - 5_000 + i * 500).toISOString(),
      tokens: { input: 10_000, output: 500 },
      success: true,
    });
  }

  // Fresh memory state
  (tracker as unknown as { resetInMemoryCountersOnly: () => void }).resetInMemoryCountersOnly();

  assert.equal(
    (tracker.getDailyRequestCount as (m: string, c?: string) => number)(
      "gemini-2.5-flash",
      "conn-seeded"
    ),
    4
  );
  assert.equal(
    (tracker.getMinuteRequestCount as (m: string, c?: string) => number)(
      "gemini-2.5-flash",
      "conn-seeded"
    ),
    4
  );
  assert.equal(
    (tracker.getMinuteTokenCount as (m: string, c?: string) => number)(
      "gemini-2.5-flash",
      "conn-seeded"
    ),
    40_000
  );

  // One more request pushes it to 5 -> RPM exhausted!
  (tracker.incrementRequestCount as (m: string, c?: string) => void)(
    "gemini-2.5-flash",
    "conn-seeded"
  );
  assert.equal(
    (tracker.isRpmExhausted as (m: string, c?: string) => boolean)(
      "gemini-2.5-flash",
      "conn-seeded"
    ),
    true
  );
});

// ── Phase C(c): Full RPM/TPM/RPD/TPD pre-dispatch gate + Retry-After + env opt-out

test("C(c): isGeminiTpmEnforcementEnabled defaults to true and honors env var opt-out ('false'/'0')", () => {
  assert.equal(tracker.isGeminiTpmEnforcementEnabled(), true);

  process.env.OMNIROUTE_GEMINI_TPM_ENFORCEMENT = "false";
  assert.equal(tracker.isGeminiTpmEnforcementEnabled(), false);

  process.env.OMNIROUTE_GEMINI_TPM_ENFORCEMENT = "0";
  assert.equal(tracker.isGeminiTpmEnforcementEnabled(), false);

  delete process.env.OMNIROUTE_GEMINI_TPM_ENFORCEMENT;
  process.env.GEMINI_TPM_ENFORCEMENT = "false";
  assert.equal(tracker.isGeminiTpmEnforcementEnabled(), false);

  delete process.env.GEMINI_TPM_ENFORCEMENT;
  assert.equal(tracker.isGeminiTpmEnforcementEnabled(), true);
});

test("C(c): pre-dispatch gate rejects RPM, TPM, and RPD with retryable 429 and window-aligned Retry-After", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new Error("fetch must not be called when pre-dispatch gate rejects");
  };

  try {
    // 1. RPM exhausted (gemini-2.5-flash: RPM=5, RPD=20)
    for (let i = 0; i < 5; i++) {
      (tracker.incrementRequestCount as (m: string, c?: string) => void)(
        "gemini-2.5-flash",
        "conn-rpm"
      );
    }
    const rpmRes = await handleChatCore(buildGeminiChatOptions({ connectionId: "conn-rpm" }));
    assert.equal(rpmRes.success, false);
    assert.equal(rpmRes.status, 429);
    assert.equal(rpmRes.errorCode, "GEMINI_RPM_EXHAUSTED");
    const rpmRetryAfter = Number(rpmRes.response?.headers.get("retry-after"));
    assert.ok(
      Number.isFinite(rpmRetryAfter) && rpmRetryAfter >= 1 && rpmRetryAfter <= 60,
      `expected RPM Retry-After in 1..60s, got ${rpmRetryAfter}`
    );

    // 2. TPM exhausted (gemini-3.5-flash-lite: TPM=250000) — default-enabled in Phase C!
    (tracker.incrementTokenUsage as (m: string, t: number, c?: string) => void)(
      "gemini-3.5-flash-lite",
      250_000,
      "conn-tpm"
    );
    const tpmRes = await handleChatCore(
      buildGeminiChatOptions({ connectionId: "conn-tpm", model: "gemini-3.5-flash-lite" })
    );
    assert.equal(tpmRes.success, false);
    assert.equal(tpmRes.status, 429);
    assert.equal(tpmRes.errorCode, "GEMINI_TPM_EXHAUSTED");
    const tpmRetryAfter = Number(tpmRes.response?.headers.get("retry-after"));
    assert.ok(
      Number.isFinite(tpmRetryAfter) && tpmRetryAfter >= 1 && tpmRetryAfter <= 60,
      `expected TPM Retry-After in 1..60s, got ${tpmRetryAfter}`
    );

    // 3. RPD exhausted (gemini-2.5-flash: RPD=20) — Retry-After aligns to next Pacific midnight
    for (let i = 0; i < 20; i++) {
      (tracker.incrementDailyRequestCount as (m: string, c?: string) => void)(
        "gemini-2.5-flash",
        "conn-rpd"
      );
    }
    const rpdRes = await handleChatCore(buildGeminiChatOptions({ connectionId: "conn-rpd" }));
    assert.equal(rpdRes.success, false);
    assert.equal(rpdRes.status, 429);
    assert.equal(rpdRes.errorCode, "GEMINI_RPD_EXHAUSTED");
    const rpdRetryAfter = Number(rpdRes.response?.headers.get("retry-after"));
    const expectedMidnightSec = Math.ceil(
      (
        tracker as unknown as { getMsUntilNextPacificMidnight: () => number }
      ).getMsUntilNextPacificMidnight() / 1000
    );
    assert.ok(
      Math.abs(rpdRetryAfter - expectedMidnightSec) <= 5,
      `expected RPD Retry-After ~${expectedMidnightSec}s (next PT midnight), got ${rpdRetryAfter}s`
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("C(c): account rotation falls back from locally exhausted Key A to healthy Key B without hard-cooling Key A", async () => {
  const connA = (await providersDb.createProviderConnection({
    provider: "gemini",
    authType: "apikey",
    name: "Gemini Key A",
    apiKey: "AIza-key-A",
    isActive: true,
    priority: 1,
    providerSpecificData: {
      forceStream: false,
      tier: "free",
      baseUrl: "https://gemini-rotate.example.test/v1beta/models",
    },
  })) as { id: string };

  await providersDb.createProviderConnection({
    provider: "gemini",
    authType: "apikey",
    name: "Gemini Key B",
    apiKey: "AIza-key-B",
    isActive: true,
    priority: 2,
    providerSpecificData: {
      forceStream: false,
      tier: "free",
      baseUrl: "https://gemini-rotate.example.test/v1beta/models",
    },
  });

  // Exhaust Key A locally on gemini-2.5-flash
  for (let i = 0; i < 5; i++) {
    (tracker.incrementRequestCount as (m: string, c?: string) => void)(
      "gemini-2.5-flash",
      connA.id
    );
  }

  const originalFetch = globalThis.fetch;
  const usedApiKeys: string[] = [];
  globalThis.fetch = async (_input, init = {}) => {
    const hdrs = new Headers(init.headers as HeadersInit);
    usedApiKeys.push(hdrs.get("x-goog-api-key") || hdrs.get("authorization") || "");
    return makeGeminiOkResponse(42);
  };

  try {
    const body = {
      model: "gemini/gemini-2.5-flash",
      messages: [{ role: "user", content: "rotate please" }],
      stream: false,
    };
    const request = new Request("http://localhost/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const response = await handleChat(request, {
      endpoint: "/v1/chat/completions",
      body,
      headers: new Headers({ "content-type": "application/json" }),
    });

    assert.equal(response.status, 200);
    assert.deepEqual(
      usedApiKeys,
      ["AIza-key-B"],
      "must rotate to Key B without hitting upstream on Key A"
    );

    // Key A must NOT be put into hard connection cooldown/unavailable state
    const freshA = (await providersDb.getProviderConnectionById(connA.id)) as {
      rateLimitedUntil?: string | null;
      testStatus?: string | null;
    };
    assert.equal(freshA.rateLimitedUntil ?? null, null, "Key A must not be hard-cooled");
    assert.notEqual(freshA.testStatus, "unavailable", "Key A must not be marked unavailable");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// ── Phase C(d): rateLimitOverrides wiring (rpd, tpd, rpm, tpm) ──────────────

test("C(d): DB rateLimitOverrides threads through getProviderCredentials and wins over static limits (lower, raise, and TPD)", async () => {
  const connLower = (await providersDb.createProviderConnection({
    provider: "gemini",
    authType: "apikey",
    name: "Gemini Low Override",
    apiKey: "AIza-low",
    isActive: true,
    rateLimitOverrides: { rpd: 2, tpd: 1000, rpm: 2, tpm: 500 },
  })) as { id: string };

  const creds = (await auth.getProviderCredentials("gemini", null, [connLower.id])) as {
    connectionId: string;
    rateLimitOverrides?: Record<string, number> | null;
  };
  assert.ok(creds, "expected credentials from DB");
  assert.deepEqual(creds.rateLimitOverrides, { rpd: 2, tpd: 1000, rpm: 2, tpm: 500 });

  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = async () => {
    fetchCalls += 1;
    return makeGeminiOkResponse(10);
  };

  try {
    // Lower override: static RPD=20, override RPD=2 -> 2 requests exhausts it
    (tracker.incrementDailyRequestCount as (m: string, c?: string) => void)(
      "gemini-2.5-flash",
      connLower.id
    );
    (tracker.incrementDailyRequestCount as (m: string, c?: string) => void)(
      "gemini-2.5-flash",
      connLower.id
    );
    const lowRes = await handleChatCore(
      buildGeminiChatOptions({
        connectionId: connLower.id,
        rateLimitOverrides: creds.rateLimitOverrides,
      })
    );
    assert.equal(fetchCalls, 0);
    assert.equal(lowRes.success, false);
    assert.equal(lowRes.status, 429);
    assert.equal(lowRes.errorCode, "GEMINI_RPD_EXHAUSTED");

    // Raise override: static RPD=20 & RPM=5, override RPD=50 & RPM=50 -> 25 requests STILL allowed!
    for (let i = 0; i < 25; i++) {
      (tracker.incrementRequestCount as (m: string, c?: string) => void)(
        "gemini-2.5-flash",
        "conn-paid"
      );
    }
    const raisedRes = await handleChatCore(
      buildGeminiChatOptions({
        connectionId: "conn-paid",
        rateLimitOverrides: { rpd: 50, rpm: 50 },
      })
    );
    assert.equal(fetchCalls, 1);
    assert.equal(raisedRes.success, true);
    await raisedRes.response?.text();

    // TPD override enforcement: daily tokens >= tpd -> 429 GEMINI_TPD_EXHAUSTED with PT midnight Retry-After
    (tracker.incrementTokenUsage as (m: string, t: number, c?: string) => void)(
      "gemini-2.5-flash",
      1_000,
      "conn-tpd"
    );
    const tpdRes = await handleChatCore(
      buildGeminiChatOptions({
        connectionId: "conn-tpd",
        rateLimitOverrides: { tpd: 1_000 },
      })
    );
    assert.equal(tpdRes.success, false);
    assert.equal(tpdRes.status, 429);
    assert.equal(tpdRes.errorCode, "GEMINI_TPD_EXHAUSTED");
    const tpdRetryAfter = Number(tpdRes.response?.headers.get("retry-after"));
    assert.ok(tpdRetryAfter >= 1, "TPD rejection must include Retry-After header");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// ── Phase C(e): Non-chat endpoints (Embeddings + Audio/TTS) ─────────────────

test("C(e): /v1/embeddings handler tracks per-(connectionId, model) counters and enforces Gemini pre-dispatch limits", async () => {
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = async () => {
    fetchCalls += 1;
    return new Response(
      JSON.stringify({
        data: [{ object: "embedding", embedding: [0.1, 0.2], index: 0 }],
        usage: { prompt_tokens: 120, total_tokens: 120 },
      }),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  };

  try {
    // Dispatch on conn-embed-a with rateLimitOverrides.rpm = 1
    const res1 = await handleEmbedding({
      body: { model: "gemini/gemini-embedding-001", input: "hello world" },
      credentials: {
        apiKey: "AIza-embed-a",
        rateLimitOverrides: { rpm: 1 },
      } as { apiKey?: string; rateLimitOverrides?: Record<string, number> },
      connectionId: "conn-embed-a",
      log: undefined,
    });
    assert.equal(res1.success, true);
    assert.equal(fetchCalls, 1);
    assert.equal(
      (tracker.getMinuteRequestCount as (m: string, c?: string) => number)(
        "gemini-embedding-001",
        "conn-embed-a"
      ),
      1
    );
    assert.equal(
      (tracker.getDailyRequestCount as (m: string, c?: string) => number)(
        "gemini-embedding-001",
        "conn-embed-a"
      ),
      1
    );
    assert.equal(
      (tracker.getMinuteTokenCount as (m: string, c?: string) => number)(
        "gemini-embedding-001",
        "conn-embed-a"
      ),
      120
    );

    // Second request on conn-embed-a is rejected locally with 429 + Retry-After
    const res2 = await handleEmbedding({
      body: { model: "gemini/gemini-embedding-001", input: "blocked" },
      credentials: {
        apiKey: "AIza-embed-a",
        rateLimitOverrides: { rpm: 1 },
      } as { apiKey?: string; rateLimitOverrides?: Record<string, number> },
      connectionId: "conn-embed-a",
      log: undefined,
    });
    assert.equal(res2.success, false);
    assert.equal(res2.status, 429);
    assert.equal(fetchCalls, 1, "must not call upstream when embedding limit is exhausted");
    assert.ok(Number(res2.headers?.get("retry-after")) >= 1);

    // Separate connection conn-embed-b is isolated and succeeds
    const resB = await handleEmbedding({
      body: { model: "gemini/gemini-embedding-001", input: "allowed on key b" },
      credentials: { apiKey: "AIza-embed-b" },
      connectionId: "conn-embed-b",
      log: undefined,
    });
    assert.equal(resB.success, true);
    assert.equal(fetchCalls, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("C(e): Gemini Audio/TTS handler tracks per-(connectionId, model) counters and enforces pre-dispatch limits", async () => {
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = async () => {
    fetchCalls += 1;
    return Response.json({
      candidates: [
        {
          content: {
            parts: [
              {
                inlineData: {
                  data: Buffer.from([1, 2, 3, 4]).toString("base64"),
                  mimeType: "audio/L16;codec=pcm;rate=24000",
                },
              },
            ],
          },
        },
      ],
      usageMetadata: { promptTokenCount: 25 },
    });
  };

  try {
    // gemini-2.5-flash-preview-tts has static RPM=3, RPD=10 (when classified free-tier)
    for (let i = 0; i < 3; i++) {
      const res = await handleAudioSpeech({
        body: { model: "google/gemini-2.5-flash-preview-tts", input: `Say ${i}` },
        credentials: { apiKey: "AIza-tts-a", connectionId: "conn-tts-a", tier: "free" },
      });
      assert.equal(res.status, 200);
    }
    assert.equal(fetchCalls, 3);
    assert.equal(
      (tracker.getMinuteRequestCount as (m: string, c?: string) => number)(
        "gemini-2.5-flash-preview-tts",
        "conn-tts-a"
      ),
      3
    );
    assert.equal(
      (tracker.getMinuteTokenCount as (m: string, c?: string) => number)(
        "gemini-2.5-flash-preview-tts",
        "conn-tts-a"
      ),
      75
    );

    // 4th request on conn-tts-a hits RPM=3 pre-dispatch 429 without calling fetch
    const blocked = await handleAudioSpeech({
      body: { model: "google/gemini-2.5-flash-preview-tts", input: "Blocked" },
      credentials: { apiKey: "AIza-tts-a", connectionId: "conn-tts-a", tier: "free" },
    });
    assert.equal(blocked.status, 429);
    assert.equal(fetchCalls, 3);
    assert.ok(Number(blocked.headers.get("retry-after")) >= 1);

    // conn-tts-b is isolated and succeeds
    const resB = await handleAudioSpeech({
      body: { model: "google/gemini-2.5-flash-preview-tts", input: "Allowed on B" },
      credentials: { apiKey: "AIza-tts-b", connectionId: "conn-tts-b", tier: "free" },
    });
    assert.equal(resB.status, 200);
    assert.equal(fetchCalls, 4);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// ── R2 Remediation Tests (Findings 1, 2, 3, 4, 6, 7) ────────────────────────

test("R2 #1: unclassified Gemini keys default to free-tier caps in auto mode while paid and opted-out keys bypass static limits", async () => {
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = async () => {
    fetchCalls += 1;
    return makeGeminiOkResponse(25);
  };

  try {
    // 1. Unclassified dashboard key (Issue #44 / #47): in default auto mode, after 25 requests
    // (exceeds free-tier 5 RPM & 20 RPD), pre-dispatch enforces static free-tier caps.
    for (let i = 0; i < 25; i++) {
      tracker.incrementRequestCount("gemini-2.5-flash", "conn-unclassified");
    }
    const unclassifiedBlocked = await handleChatCore(
      buildGeminiChatOptions({ connectionId: "conn-unclassified", tier: null })
    );
    assert.equal(unclassifiedBlocked.success, false);
    assert.equal(unclassifiedBlocked.status, 429);
    assert.equal(unclassifiedBlocked.errorCode, "GEMINI_RPD_EXHAUSTED");
    assert.equal(fetchCalls, 0);

    // Global opt-out (OMNIROUTE_GEMINI_FREE_TIER_ENFORCEMENT=off) disables static free-tier gating
    process.env.OMNIROUTE_GEMINI_FREE_TIER_ENFORCEMENT = "off";
    const offRes = await handleChatCore(
      buildGeminiChatOptions({ connectionId: "conn-unclassified", tier: null })
    );
    assert.equal(offRes.success, true);
    assert.equal(fetchCalls, 1);
    await offRes.response?.text();
    delete process.env.OMNIROUTE_GEMINI_FREE_TIER_ENFORCEMENT;

    // 2. Explicitly paid key bypasses free-tier limits EVEN when global force env is enabled.
    process.env.OMNIROUTE_GEMINI_FREE_TIER_ENFORCEMENT = "true";
    for (let i = 0; i < 25; i++) {
      tracker.incrementRequestCount("gemini-2.5-flash", "conn-paid-explicit");
    }
    const paidRes = await handleChatCore(
      buildGeminiChatOptions({ connectionId: "conn-paid-explicit", tier: "paid" })
    );
    assert.equal(paidRes.success, true);
    assert.equal(fetchCalls, 2);
    await paidRes.response?.text();

    // Per-key opt-out (rateLimitOptOut: true / enforceRateLimits: false) also bypasses all local limits
    const optOutOpts = buildGeminiChatOptions({ connectionId: "conn-unclassified", tier: null });
    optOutOpts.credentials.providerSpecificData.rateLimitOptOut = true;
    const optOutRes = await handleChatCore(optOutOpts);
    assert.equal(optOutRes.success, true);
    assert.equal(fetchCalls, 3);
    await optOutRes.response?.text();

    // While unclassified key IS capped when OMNIROUTE_GEMINI_FREE_TIER_ENFORCEMENT=true
    const optInBlocked = await handleChatCore(
      buildGeminiChatOptions({ connectionId: "conn-unclassified", tier: null })
    );
    assert.equal(optInBlocked.success, false);
    assert.equal(optInBlocked.status, 429);
    assert.equal(optInBlocked.errorCode, "GEMINI_RPD_EXHAUSTED");
    assert.equal(fetchCalls, 3);
    delete process.env.OMNIROUTE_GEMINI_FREE_TIER_ENFORCEMENT;

    // 3. Env key (GEMINI_API_KEY) without explicit tier defaults to static free-tier caps in auto mode
    process.env.GEMINI_API_KEY = "AIza-env-default";
    const envDefault = buildGeminiEnvCredentials("gemini");
    assert.ok(envDefault);
    assert.equal(envDefault.tier, undefined);
    assert.deepEqual(
      tracker.getEffectiveModelLimits("gemini-2.5-flash", {
        connectionId: envDefault.connectionId,
        credentials: envDefault,
      }),
      { rpm: 5, rpd: 20, tpm: 250_000, tpd: 0 }
    );

    // Env key explicitly tagged paid bypasses static free-tier caps
    process.env.OMNIROUTE_GEMINI_ENV_KEY_TIER = "paid";
    const envPaid = buildGeminiEnvCredentials("gemini");
    assert.ok(envPaid);
    assert.equal(envPaid.tier, "paid");
    assert.deepEqual(
      tracker.getEffectiveModelLimits("gemini-2.5-flash", {
        connectionId: envPaid.connectionId,
        credentials: envPaid,
      }),
      { rpm: 0, rpd: 0, tpm: 0, tpd: 0 }
    );

    // Env key explicitly tagged free enforces static free-tier caps
    process.env.OMNIROUTE_GEMINI_ENV_KEY_TIER = "free";
    const envFree = buildGeminiEnvCredentials("gemini");
    assert.ok(envFree);
    assert.equal(envFree.tier, "free");
    assert.deepEqual(
      tracker.getEffectiveModelLimits("gemini-2.5-flash", {
        connectionId: envFree.connectionId,
        credentials: envFree,
      }),
      { rpm: 5, rpd: 20, tpm: 250_000, tpd: 0 }
    );

    // 4. Explicit rateLimitOverrides STILL enforce on unclassified & paid keys
    tracker.incrementRequestCount("gemini-2.5-flash", "conn-paid-override");
    const overrideBlocked = await handleChatCore(
      buildGeminiChatOptions({
        connectionId: "conn-paid-override",
        tier: "paid",
        rateLimitOverrides: { rpm: 1 },
      })
    );
    assert.equal(overrideBlocked.success, false);
    assert.equal(overrideBlocked.status, 429);
    assert.equal(overrideBlocked.errorCode, "GEMINI_RPM_EXHAUSTED");
    assert.equal(fetchCalls, 3);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("R2 #2: custom alias rewritten by payload rules gates, reserves, observes 429, and accounts tokens on canonical wireModel", async () => {
  setPayloadRulesConfig({
    override: [
      {
        models: [{ name: "my-custom-flash-alias" }],
        params: { model: "gemini-2.5-flash" },
      },
    ],
  });

  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = async (_input, _init) => {
    fetchCalls += 1;
    return makeGeminiOkResponse(321);
  };

  try {
    // Non-streaming call through alias -> reserves request & accounts tokens under gemini-2.5-flash
    const res1 = await handleChatCore(
      buildGeminiChatOptions({
        connectionId: "conn-alias",
        model: "my-custom-flash-alias",
        tier: "free",
      })
    );
    assert.equal(res1.success, true);
    assert.equal(fetchCalls, 1);
    await res1.response?.text();

    assert.equal(tracker.getMinuteRequestCount("gemini-2.5-flash", "conn-alias"), 1);
    assert.equal(tracker.getMinuteTokenCount("gemini-2.5-flash", "conn-alias"), 321);

    // Verify provider_quota_state rows were written ONLY under canonical wireModel, never the alias
    const db = core.getDbInstance();
    const quotaModels = (
      db
        .prepare("SELECT model FROM provider_quota_state WHERE connection_id = ?")
        .all("conn-alias") as Array<{ model: string }>
    ).map((r) => r.model);
    assert.ok(quotaModels.some((m) => m.startsWith("gemini:gemini-2.5-flash:")));
    assert.equal(
      quotaModels.some((m) => m.includes("my-custom-flash-alias")),
      false,
      "provider_quota_state must never record counters under the custom alias"
    );

    // Exhaust remaining 4 slots directly on gemini-2.5-flash (RPM=5 total)
    for (let i = 0; i < 4; i++) {
      tracker.incrementRequestCount("gemini-2.5-flash", "conn-alias");
    }

    // Calling via the custom alias MUST now hit the exhausted gemini-2.5-flash pre-dispatch gate!
    const blocked = await handleChatCore(
      buildGeminiChatOptions({
        connectionId: "conn-alias",
        model: "my-custom-flash-alias",
        tier: "free",
      })
    );
    assert.equal(blocked.success, false);
    assert.equal(blocked.status, 429);
    assert.equal(blocked.errorCode, "GEMINI_RPM_EXHAUSTED");
    assert.equal(fetchCalls, 1, "alias rewritten to exhausted wireModel must not hit upstream");

    // 429 observation through alias also self-heals canonical wireModel (not alias)
    globalThis.fetch = async () => {
      fetchCalls += 1;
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
                    quotaId: "GenerateRequestsPerMinutePerProjectPerModel-FreeTier",
                    quotaValue: "9",
                  },
                ],
              },
            ],
          },
        }),
        { status: 429, headers: { "content-type": "application/json" } }
      );
    };
    const observed429Res = await handleChatCore(
      buildGeminiChatOptions({
        connectionId: "conn-alias-429",
        model: "my-custom-flash-alias",
        tier: "free",
      })
    );
    assert.equal(observed429Res.success, false);
    assert.equal(observed429Res.status, 429);
    assert.equal(
      tracker.getEffectiveModelLimits("gemini-2.5-flash", {
        connectionId: "conn-alias-429",
        tier: "free",
      }).rpm,
      9,
      "429 observation via alias must self-heal canonical wireModel"
    );

    // Streaming token accounting also attributes tokens to canonical wireModel
    globalThis.fetch = async () => {
      fetchCalls += 1;
      const sse = `data: ${JSON.stringify({
        candidates: [{ content: { parts: [{ text: "streamed" }] }, finishReason: "STOP" }],
        usageMetadata: { promptTokenCount: 456, candidatesTokenCount: 5, totalTokenCount: 461 },
      })}\n\n`;
      return new Response(sse, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    };

    const streamRes = await handleChatCore(
      buildGeminiChatOptions({
        connectionId: "conn-alias-stream",
        model: "my-custom-flash-alias",
        stream: true,
        tier: "free",
      })
    );
    assert.equal(streamRes.success, true);
    await streamRes.response?.text();
    assert.equal(tracker.getMinuteRequestCount("gemini-2.5-flash", "conn-alias-stream"), 1);
    assert.equal(tracker.getMinuteTokenCount("gemini-2.5-flash", "conn-alias-stream"), 456);
    const streamQuotaModels = (
      db
        .prepare("SELECT model FROM provider_quota_state WHERE connection_id = ?")
        .all("conn-alias-stream") as Array<{ model: string }>
    ).map((r) => r.model);
    assert.equal(
      streamQuotaModels.some((m) => m.includes("my-custom-flash-alias")),
      false,
      "streaming token accounting must never split onto custom alias"
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("R2 #3: concurrent chat, embedding, and TTS requests atomically reserve the last RPM slot without racing", async () => {
  const originalFetch = globalThis.fetch;
  let chatFetchCalls = 0;
  let releaseChatFetch!: () => void;
  const chatGate = new Promise<void>((resolve) => {
    releaseChatFetch = resolve;
  });

  globalThis.fetch = async () => {
    chatFetchCalls += 1;
    await chatGate;
    return makeGeminiOkResponse(10);
  };

  try {
    // 1. Chat: 1 RPM slot available, fire 3 concurrent requests
    const chatPromises = [0, 1, 2].map(() =>
      handleChatCore(
        buildGeminiChatOptions({
          connectionId: "conn-race-chat",
          rateLimitOverrides: { rpm: 1 },
        })
      )
    );
    // Allow microtasks to reach fetch
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(chatFetchCalls, 1, "only 1 concurrent chat request may enter upstream fetch");
    releaseChatFetch();
    const chatResults = await Promise.all(chatPromises);
    const chatSuccesses = chatResults.filter((r) => r.success);
    const chatRejected = chatResults.filter(
      (r) => !r.success && r.status === 429 && r.errorCode === "GEMINI_RPM_EXHAUSTED"
    );
    assert.equal(chatSuccesses.length, 1);
    assert.equal(chatRejected.length, 2);
    for (const r of chatSuccesses) await r.response?.text();

    // 2. Embeddings: 1 RPM slot available, fire 3 concurrent requests
    let embedFetchCalls = 0;
    let releaseEmbedFetch!: () => void;
    const embedGate = new Promise<void>((resolve) => {
      releaseEmbedFetch = resolve;
    });
    globalThis.fetch = async () => {
      embedFetchCalls += 1;
      await embedGate;
      return new Response(
        JSON.stringify({
          data: [{ object: "embedding", embedding: [0.5], index: 0 }],
          usage: { prompt_tokens: 10, total_tokens: 10 },
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    };
    const embedPromises = [0, 1, 2].map(() =>
      handleEmbedding({
        body: { model: "gemini/gemini-embedding-001", input: "race" },
        credentials: { apiKey: "AIza-race", rateLimitOverrides: { rpm: 1 } },
        connectionId: "conn-race-embed",
      })
    );
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(
      embedFetchCalls,
      1,
      "only 1 concurrent embedding request may enter upstream fetch"
    );
    releaseEmbedFetch();
    const embedResults = await Promise.all(embedPromises);
    assert.equal(embedResults.filter((r) => r.success).length, 1);
    assert.equal(
      embedResults.filter(
        (r) => !r.success && r.status === 429 && r.errorCode === "GEMINI_RPM_EXHAUSTED"
      ).length,
      2
    );

    // Pre-send aborted embedding request must NOT leak a slot
    const abortedController = new AbortController();
    abortedController.abort(new Error("aborted before send"));
    const abortedRes = await handleEmbedding({
      body: { model: "gemini/gemini-embedding-001", input: "aborted" },
      credentials: { apiKey: "AIza-race", rateLimitOverrides: { rpm: 1 } },
      connectionId: "conn-abort-embed",
      signal: abortedController.signal,
    });
    assert.equal(abortedRes.success, false);
    assert.equal(tracker.getMinuteRequestCount("gemini-embedding-001", "conn-abort-embed"), 0);

    // 3. Gemini TTS: 1 RPM slot available, fire 3 concurrent requests
    let ttsFetchCalls = 0;
    let releaseTtsFetch!: () => void;
    const ttsGate = new Promise<void>((resolve) => {
      releaseTtsFetch = resolve;
    });
    globalThis.fetch = async () => {
      ttsFetchCalls += 1;
      await ttsGate;
      return Response.json({
        candidates: [
          {
            content: {
              parts: [
                {
                  inlineData: {
                    data: Buffer.from([1, 2, 3, 4]).toString("base64"),
                    mimeType: "audio/L16;codec=pcm;rate=24000",
                  },
                },
              ],
            },
          },
        ],
        usageMetadata: { promptTokenCount: 12 },
      });
    };
    const ttsPromises = [0, 1, 2].map(() =>
      handleAudioSpeech({
        body: { model: "google/gemini-2.5-flash-preview-tts", input: "race" },
        credentials: {
          apiKey: "AIza-tts-race",
          connectionId: "conn-race-tts",
          rateLimitOverrides: { rpm: 1 },
        },
      })
    );
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(ttsFetchCalls, 1, "only 1 concurrent TTS request may enter upstream fetch");
    releaseTtsFetch();
    const ttsResults = await Promise.all(ttsPromises);
    assert.equal(ttsResults.filter((r) => r.status === 200).length, 1);
    assert.equal(ttsResults.filter((r) => r.status === 429).length, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("R2 #4: SQLite rolling 60s RPM/TPM samples survive restart across wall-clock minute boundaries without usage_history", () => {
  // Request & tokens recorded at 12:00:59.000Z (1 second before wall-clock minute boundary)
  const tBeforeBoundary = Date.parse("2026-11-25T12:00:59.000Z");
  tracker.incrementRequestCount("gemini-2.5-flash-preview-tts", "conn-boundary", tBeforeBoundary);
  tracker.incrementRequestCount("gemini-2.5-flash-preview-tts", "conn-boundary", tBeforeBoundary);
  tracker.incrementRequestCount("gemini-2.5-flash-preview-tts", "conn-boundary", tBeforeBoundary);
  tracker.incrementTokenUsage(
    "gemini-2.5-flash-preview-tts",
    4200,
    "conn-boundary",
    tBeforeBoundary
  );

  // Ensure usage_history is completely empty (e.g. TTS or pre-completion request)
  const db = core.getDbInstance();
  const historyCount = (
    db.prepare("SELECT COUNT(*) as c FROM usage_history").get() as { c: number }
  ).c;
  assert.equal(historyCount, 0);

  // Simulate process restart across wall-clock minute boundary: now = 12:01:01.000Z
  tracker.resetInMemoryCountersOnly();
  const tAfterBoundary = Date.parse("2026-11-25T12:01:01.000Z");

  assert.equal(
    tracker.getMinuteRequestCount("gemini-2.5-flash-preview-tts", "conn-boundary", tAfterBoundary),
    3,
    "rolling RPM samples must survive restart across wall-clock minute boundary"
  );
  assert.equal(
    tracker.getMinuteTokenCount("gemini-2.5-flash-preview-tts", "conn-boundary", tAfterBoundary),
    4200,
    "rolling TPM samples must survive restart across wall-clock minute boundary"
  );

  // Pre-dispatch gate at 12:01:01 still sees RPM=3/3 exhausted (with ~58s Retry-After)
  const checkAfterRestart = tracker.checkGeminiPreDispatchLimit("gemini-2.5-flash-preview-tts", {
    connectionId: "conn-boundary",
    tier: "free",
    nowMs: tAfterBoundary,
  });
  assert.equal(checkAfterRestart.allowed, false);
  assert.equal(checkAfterRestart.errorCode, "GEMINI_RPM_EXHAUSTED");
  assert.ok(
    (checkAfterRestart.retryAfterSeconds ?? 0) >= 57 &&
      (checkAfterRestart.retryAfterSeconds ?? 0) <= 59,
    `expected ~58s Retry-After, got ${checkAfterRestart.retryAfterSeconds}s`
  );

  // Once 60s actually elapse (12:02:00.000Z), the rolling samples expire naturally
  const tExpired = Date.parse("2026-11-25T12:02:00.000Z");
  assert.equal(
    tracker.getMinuteRequestCount("gemini-2.5-flash-preview-tts", "conn-boundary", tExpired),
    0
  );
  assert.equal(
    tracker.getMinuteTokenCount("gemini-2.5-flash-preview-tts", "conn-boundary", tExpired),
    0
  );
});

test("R2 #6: local Gemini pre-dispatch 429 in pinned combo preserves provenance across drainErrorResponse, skips lockout/exhaustion, and advances in priority and round-robin", async () => {
  const connA = (await providersDb.createProviderConnection({
    provider: "gemini",
    authType: "apikey",
    name: "Combo Gemini A",
    apiKey: "AIza-combo-A",
    isActive: true,
    priority: 1,
    providerSpecificData: {
      forceStream: false,
      tier: "free",
      baseUrl: "https://gemini-combo.example.test/v1beta/models",
    },
  })) as { id: string };

  const connB = (await providersDb.createProviderConnection({
    provider: "gemini",
    authType: "apikey",
    name: "Combo Gemini B",
    apiKey: "AIza-combo-B",
    isActive: true,
    priority: 2,
    providerSpecificData: {
      forceStream: false,
      tier: "free",
      baseUrl: "https://gemini-combo.example.test/v1beta/models",
    },
  })) as { id: string };

  // Locally exhaust connA RPM (5/5) on gemini-2.5-flash
  for (let i = 0; i < 5; i++) {
    tracker.incrementRequestCount("gemini-2.5-flash", connA.id);
  }

  const originalFetch = globalThis.fetch;
  const usedApiKeys: string[] = [];
  globalThis.fetch = async (_input, init = {}) => {
    const hdrs = new Headers(init.headers as HeadersInit);
    usedApiKeys.push(hdrs.get("x-goog-api-key") || hdrs.get("authorization") || "");
    return makeGeminiOkResponse(30);
  };

  type AttemptRecord = {
    modelStr: string;
    connectionId: string | null;
    status: number;
    trustedPreDispatch: boolean;
  };

  const makePinnedSingleModel = (comboName: string, attempts: AttemptRecord[]) => {
    return async (
      reqBody: Record<string, unknown>,
      modelStr: string,
      opts?: { connectionId?: string | null }
    ) => {
      const reqHeaders = new Headers({ "content-type": "application/json" });
      if (opts?.connectionId) {
        reqHeaders.set("x-omniroute-connection", opts.connectionId);
      }
      const req = new Request("http://localhost/v1/chat/completions", {
        method: "POST",
        headers: reqHeaders,
        body: JSON.stringify({ ...reqBody, model: modelStr }),
      });
      const res = await handleChat(req, {
        endpoint: "/v1/chat/completions",
        body: { ...reqBody, model: modelStr },
        headers: reqHeaders,
        isCombo: true,
        comboName,
      });
      attempts.push({
        modelStr,
        connectionId: opts?.connectionId ?? null,
        status: res.status,
        trustedPreDispatch: getTrustedGeminiPreDispatchResponse(res) !== null,
      });
      return res;
    };
  };

  const comboSettings = {
    modelLockout: {
      enabled: true,
      errorCodes: [429],
      baseCooldownMs: 60_000,
      maxCooldownMs: 600_000,
    },
    providerCooldown: {
      enabled: true,
      baseCooldownMs: 60_000,
      maxCooldownMs: 600_000,
    },
  };

  try {
    // Direct provenance check across drainErrorResponse on a pinned handleChat 429
    const directHeaders = new Headers({
      "content-type": "application/json",
      "x-omniroute-connection": connA.id,
    });
    const directReq = new Request("http://localhost/v1/chat/completions", {
      method: "POST",
      headers: directHeaders,
      body: JSON.stringify({
        model: "gemini/gemini-2.5-flash",
        messages: [{ role: "user", content: "direct pinned check" }],
        stream: false,
      }),
    });
    const direct429 = await handleChat(directReq, {
      endpoint: "/v1/chat/completions",
      body: {
        model: "gemini/gemini-2.5-flash",
        messages: [{ role: "user", content: "direct pinned check" }],
        stream: false,
      },
      headers: directHeaders,
      isCombo: true,
      comboName: "gemini-pinned-direct",
    });
    assert.equal(direct429.status, 429);
    assert.notEqual(
      getTrustedGeminiPreDispatchResponse(direct429),
      null,
      "handleChat must preserve trusted Gemini pre-dispatch provenance on pinned 429"
    );
    const drained429 = await drainErrorResponse(direct429);
    assert.notEqual(
      getTrustedGeminiPreDispatchResponse(drained429.response),
      null,
      "drainErrorResponse must preserve trusted Gemini pre-dispatch provenance"
    );

    // 1. Pinned priority combo: connA returns 429 to handleComboChat -> advances to connB without lockout
    const priorityAttempts: AttemptRecord[] = [];
    const priorityBody = {
      model: "gemini-pinned-combo",
      messages: [{ role: "user", content: "hello combo" }],
      stream: false,
    };
    const priorityCombo = {
      id: "combo-gemini-r2",
      name: "gemini-pinned-combo",
      strategy: "priority",
      models: [
        { model: "gemini/gemini-2.5-flash", connectionId: connA.id },
        { model: "gemini/gemini-2.5-flash", connectionId: connB.id },
      ],
    };

    const res = await handleComboChat({
      body: priorityBody,
      combo: priorityCombo,
      handleSingleModel: makePinnedSingleModel(priorityCombo.name, priorityAttempts),
      log: silentLog,
      settings: comboSettings,
    });

    assert.equal(res.status, 200, "healthy pinned sibling connB must execute and succeed");
    assert.deepEqual(usedApiKeys, ["AIza-combo-B"]);
    assert.deepEqual(
      priorityAttempts,
      [
        {
          modelStr: "gemini/gemini-2.5-flash",
          connectionId: connA.id,
          status: 429,
          trustedPreDispatch: true,
        },
        {
          modelStr: "gemini/gemini-2.5-flash",
          connectionId: connB.id,
          status: 200,
          trustedPreDispatch: false,
        },
      ],
      "handleChat must return pinned connA 429 back into handleComboChat before connB runs"
    );

    // connA must NOT receive a combo model lockout or DB cooldown
    assert.equal(
      fallback.getModelLockoutInfo("gemini", connA.id, "gemini-2.5-flash"),
      null,
      "local Gemini pre-dispatch 429 must not trigger combo model lockout on connA"
    );
    const freshA = (await providersDb.getProviderConnectionById(connA.id)) as {
      rateLimitedUntil?: string | null;
    };
    assert.equal(freshA.rateLimitedUntil ?? null, null);

    // 2. Prove connA was NOT added to exhaustedConnections:
    // Exhaust connB on gemini-2.5-flash too, then follow with connA on gemini-2.5-pro.
    // If drainErrorResponse had dropped WeakMap provenance, connA would be marked exhausted
    // on target #1 and target #3 on connA would be skipped.
    for (let i = 0; i < 5; i++) {
      tracker.incrementRequestCount("gemini-2.5-flash", connB.id);
    }
    usedApiKeys.length = 0;
    const exhaustionAttempts: AttemptRecord[] = [];
    const exhaustionCombo = {
      id: "combo-gemini-r2-no-exhaust",
      name: "gemini-pinned-no-exhaust",
      strategy: "priority",
      models: [
        { model: "gemini/gemini-2.5-flash", connectionId: connA.id },
        { model: "gemini/gemini-2.5-flash", connectionId: connB.id },
        { model: "gemini/gemini-2.5-pro", connectionId: connA.id },
      ],
    };

    const noExhaustRes = await handleComboChat({
      body: {
        model: exhaustionCombo.name,
        messages: [{ role: "user", content: "fallback to connA on another model" }],
        stream: false,
      },
      combo: exhaustionCombo,
      handleSingleModel: makePinnedSingleModel(exhaustionCombo.name, exhaustionAttempts),
      log: silentLog,
      settings: comboSettings,
    });

    assert.equal(
      noExhaustRes.status,
      200,
      "subsequent target on connA with a healthy model must still execute (not marked exhausted)"
    );
    assert.deepEqual(usedApiKeys, ["AIza-combo-A"]);
    assert.deepEqual(exhaustionAttempts, [
      {
        modelStr: "gemini/gemini-2.5-flash",
        connectionId: connA.id,
        status: 429,
        trustedPreDispatch: true,
      },
      {
        modelStr: "gemini/gemini-2.5-flash",
        connectionId: connB.id,
        status: 429,
        trustedPreDispatch: true,
      },
      {
        modelStr: "gemini/gemini-2.5-pro",
        connectionId: connA.id,
        status: 200,
        trustedPreDispatch: false,
      },
    ]);
    assert.equal(fallback.getModelLockoutInfo("gemini", connA.id, "gemini-2.5-flash"), null);
    assert.equal(fallback.getModelLockoutInfo("gemini", connB.id, "gemini-2.5-flash"), null);

    // 3. Round-robin strategy also skips lockout/cooldown and advances from connA to connB
    for (let i = 0; i < 10; i++) {
      tracker.incrementRequestCount("gemini-2.5-flash-lite", connA.id);
    }
    usedApiKeys.length = 0;
    const rrAttempts: AttemptRecord[] = [];
    const rrCombo = {
      id: "combo-gemini-r2-rr",
      name: "gemini-pinned-round-robin",
      strategy: "round-robin",
      models: [
        { model: "gemini/gemini-2.5-flash-lite", connectionId: connA.id },
        { model: "gemini/gemini-2.5-flash-lite", connectionId: connB.id },
      ],
    };

    const rrRes = await handleComboChat({
      body: {
        model: rrCombo.name,
        messages: [{ role: "user", content: "hello round robin" }],
        stream: false,
      },
      combo: rrCombo,
      handleSingleModel: makePinnedSingleModel(rrCombo.name, rrAttempts),
      log: silentLog,
      settings: comboSettings,
    });

    assert.equal(
      rrRes.status,
      200,
      "round-robin must advance past locally exhausted connA to connB"
    );
    assert.deepEqual(usedApiKeys, ["AIza-combo-B"]);
    assert.deepEqual(rrAttempts, [
      {
        modelStr: "gemini/gemini-2.5-flash-lite",
        connectionId: connA.id,
        status: 429,
        trustedPreDispatch: true,
      },
      {
        modelStr: "gemini/gemini-2.5-flash-lite",
        connectionId: connB.id,
        status: 200,
        trustedPreDispatch: false,
      },
    ]);
    assert.equal(
      fallback.getModelLockoutInfo("gemini", connA.id, "gemini-2.5-flash-lite"),
      null,
      "round-robin local Gemini pre-dispatch 429 must not trigger model lockout on connA"
    );
    const freshAAfterRr = (await providersDb.getProviderConnectionById(connA.id)) as {
      rateLimitedUntil?: string | null;
    };
    assert.equal(freshAAfterRr.rateLimitedUntil ?? null, null);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("R2 #7: unpinned embeddings and audio/speech routes rotate past locally exhausted Gemini key A to healthy key B", async () => {
  const connA = (await providersDb.createProviderConnection({
    provider: "gemini",
    authType: "apikey",
    name: "Gemini Modal A",
    apiKey: "AIza-modal-A",
    isActive: true,
    priority: 1,
    providerSpecificData: { tier: "free" },
    rateLimitOverrides: { rpm: 1 },
  })) as { id: string };

  const connB = (await providersDb.createProviderConnection({
    provider: "gemini",
    authType: "apikey",
    name: "Gemini Modal B",
    apiKey: "AIza-modal-B",
    isActive: true,
    priority: 2,
    providerSpecificData: { tier: "free" },
    rateLimitOverrides: { rpm: 5 },
  })) as { id: string };

  // Locally exhaust connA on both embedding and TTS models
  tracker.incrementRequestCount("gemini-embedding-001", connA.id);
  tracker.incrementRequestCount("gemini-2.5-flash-preview-tts", connA.id);

  const originalFetch = globalThis.fetch;
  const usedEmbedKeys: string[] = [];
  const usedSpeechKeys: string[] = [];

  globalThis.fetch = async (input, init = {}) => {
    const url = String(input);
    const hdrs = new Headers(init.headers as HeadersInit);
    const key = hdrs.get("x-goog-api-key") || hdrs.get("authorization") || "";
    if (url.includes("embedContent") || url.includes("embeddings")) {
      usedEmbedKeys.push(key);
      return new Response(
        JSON.stringify({
          embedding: { values: [0.1, 0.2, 0.3] },
          data: [{ object: "embedding", embedding: [0.1, 0.2, 0.3], index: 0 }],
          usage: { prompt_tokens: 8, total_tokens: 8 },
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    usedSpeechKeys.push(key);
    return Response.json({
      candidates: [
        {
          content: {
            parts: [
              {
                inlineData: {
                  data: Buffer.from([1, 2, 3, 4]).toString("base64"),
                  mimeType: "audio/L16;codec=pcm;rate=24000",
                },
              },
            ],
          },
        },
      ],
      usageMetadata: { promptTokenCount: 9 },
    });
  };

  try {
    // 1. Unpinned embeddings rotates from exhausted connA to healthy connB
    const embedRes = await createEmbeddingResponse({
      model: "gemini/gemini-embedding-001",
      input: "hello rotation",
    });
    assert.equal(embedRes.status, 200);
    assert.equal(embedRes.headers.get("X-OmniRoute-Selected-Connection-Id"), connB.id);
    assert.equal(usedEmbedKeys.length, 1);
    assert.ok(usedEmbedKeys[0].includes("AIza-modal-B"), `expected key B, got ${usedEmbedKeys[0]}`);

    // 2. Unpinned /v1/audio/speech rotates from exhausted connA to healthy connB
    const speechReq = new Request("http://localhost/v1/audio/speech", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "google/gemini-2.5-flash-preview-tts",
        input: "hello speech rotation",
      }),
    });
    const speechRes = await audioSpeechPost(speechReq, {});
    assert.equal(speechRes.status, 200);
    assert.deepEqual(usedSpeechKeys, ["AIza-modal-B"]);

    // connA must NOT be placed into persistent rateLimitedUntil cooldown
    const freshA = (await providersDb.getProviderConnectionById(connA.id)) as {
      rateLimitedUntil?: string | null;
      testStatus?: string | null;
    };
    assert.equal(freshA.rateLimitedUntil ?? null, null, "connA must not be hard-cooled");
    assert.notEqual(freshA.testStatus, "unavailable");

    // 3. When ALL keys are locally exhausted, embeddings & speech return 429 with Retry-After
    for (let i = 0; i < 5; i++) {
      tracker.incrementRequestCount("gemini-embedding-001", connB.id);
      tracker.incrementRequestCount("gemini-2.5-flash-preview-tts", connB.id);
    }
    const embedAllBlocked = await createEmbeddingResponse({
      model: "gemini/gemini-embedding-001",
      input: "all blocked",
    });
    assert.equal(embedAllBlocked.status, 429);
    assert.ok(Number(embedAllBlocked.headers.get("retry-after")) >= 1);

    const speechAllBlocked = await audioSpeechPost(
      new Request("http://localhost/v1/audio/speech", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "google/gemini-2.5-flash-preview-tts",
          input: "all blocked",
        }),
      }),
      {}
    );
    assert.equal(speechAllBlocked.status, 429);
    assert.ok(Number(speechAllBlocked.headers.get("retry-after")) >= 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// ── Round 2 [P1] Regression Tests ───────────────────────────────────────────

function makeTruncatedGeminiSseResponse(): Response {
  const chunk = JSON.stringify({
    candidates: [{ content: { parts: [{ text: "PARTIAL" }] } }],
  });
  return new Response(`data: ${chunk}\n\n`, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

function makeCompleteGeminiSseResponse(): Response {
  const chunk = JSON.stringify({
    candidates: [{ content: { parts: [{ text: "RECOVERED" }] }, finishReason: "STOP" }],
    usageMetadata: {
      promptTokenCount: 15,
      candidatesTokenCount: 5,
      totalTokenCount: 20,
    },
  });
  return new Response(`data: ${chunk}\n\ndata: [DONE]\n\n`, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

test("R2 [P1-1a]: pre-send abort during proactive OAuth refreshCredentials releases RPM & RPD slots in memory and SQLite", async () => {
  const originalFetch = globalThis.fetch;
  const connId = "conn-p1-1a-oauth";
  let oauthRefreshCalls = 0;
  let generateContentCalls = 0;
  let releaseRefresh!: () => void;
  const refreshGate = new Promise<void>((resolve) => {
    releaseRefresh = resolve;
  });

  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.includes("oauth2.googleapis.com/token")) {
      oauthRefreshCalls += 1;
      await refreshGate;
      return Response.json({
        access_token: "ya29.p1-1a-refreshed",
        expires_in: 3600,
      });
    }
    generateContentCalls += 1;
    return makeGeminiOkResponse(20);
  };

  try {
    const abortController = new AbortController();
    const expiredIso = new Date(Date.now() - 60_000).toISOString();
    const body = {
      model: "gemini-2.5-flash",
      messages: [{ role: "user", content: "abort during refresh" }],
      stream: false,
    };

    const abortedPromise = handleChatCore({
      body,
      modelInfo: { provider: "gemini", model: "gemini-2.5-flash", extendedContext: false },
      credentials: {
        accessToken: "ya29.p1-1a-stale",
        refreshToken: "1//refresh-p1-1a",
        expiresAt: expiredIso,
        connectionId: connId,
        rateLimitOverrides: { rpm: 1, rpd: 1 },
        providerSpecificData: { forceStream: false, tier: "free" },
      },
      connectionId: connId,
      clientRawRequest: {
        endpoint: "/v1/chat/completions",
        body,
        headers: new Headers({ accept: "application/json" }),
        signal: abortController.signal,
      },
      userAgent: "unit-test",
      log: silentLog,
    });

    // Wait for proactive OAuth refresh to start, then abort before generateContent is sent
    const deadline = Date.now() + 2000;
    while (oauthRefreshCalls === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(oauthRefreshCalls, 1, "proactive OAuth refresh must have started");
    abortController.abort(new Error("client aborted during proactive OAuth refresh"));
    releaseRefresh();

    const firstRes = await abortedPromise;
    // Give any trailing microtasks a tick to verify the aborted executor never calls fetch
    await new Promise((r) => setTimeout(r, 25));

    assert.equal(firstRes.success, false, "aborted request must fail");
    assert.equal(
      generateContentCalls,
      0,
      "aborted request must never dispatch upstream generateContent"
    );

    // Both in-memory tracker and SQLite provider_quota_state must reflect 0 consumed slots
    assert.equal(tracker.getMinuteRequestCount("gemini-2.5-flash", connId), 0);
    assert.equal(tracker.getDailyRequestCount("gemini-2.5-flash", connId), 0);

    const db = core.getDbInstance();
    const rpdRow = db
      .prepare("SELECT tokens_used FROM provider_quota_state WHERE connection_id = ? AND model = ?")
      .get(connId, "gemini:gemini-2.5-flash:rpd") as { tokens_used: number } | undefined;
    assert.equal(rpdRow?.tokens_used ?? 0, 0, "SQLite RPD row must be released back to 0");
    const rpmRows = db
      .prepare(
        "SELECT tokens_used FROM provider_quota_state WHERE connection_id = ? AND model LIKE ?"
      )
      .all(connId, "gemini:gemini-2.5-flash:rpm:s:%") as Array<{ tokens_used: number }>;
    assert.equal(
      rpmRows.reduce((sum, r) => sum + Number(r.tokens_used || 0), 0),
      0,
      "SQLite rolling RPM sample rows must be released back to 0"
    );

    // Re-hydrating from SQLite after simulated restart must also see 0
    tracker.resetInMemoryCountersOnly();
    assert.equal(tracker.getMinuteRequestCount("gemini-2.5-flash", connId), 0);
    assert.equal(tracker.getDailyRequestCount("gemini-2.5-flash", connId), 0);

    // Subsequent healthy request with rpm: 1, rpd: 1 must succeed
    const futureIso = new Date(Date.now() + 3600_000).toISOString();
    const nextRes = await handleChatCore({
      body,
      modelInfo: { provider: "gemini", model: "gemini-2.5-flash", extendedContext: false },
      credentials: {
        accessToken: "ya29.p1-1a-refreshed",
        refreshToken: "1//refresh-p1-1a",
        expiresAt: futureIso,
        connectionId: connId,
        rateLimitOverrides: { rpm: 1, rpd: 1 },
        providerSpecificData: { forceStream: false, tier: "free" },
      },
      connectionId: connId,
      clientRawRequest: {
        endpoint: "/v1/chat/completions",
        body,
        headers: new Headers({ accept: "application/json" }),
      },
      userAgent: "unit-test",
      log: silentLog,
    });
    assert.equal(nextRes.success, true, "subsequent request must succeed after pre-send release");
    assert.equal(nextRes.response.status, 200);
    assert.equal(generateContentCalls, 1);
    assert.equal(tracker.getMinuteRequestCount("gemini-2.5-flash", connId), 1);
    assert.equal(tracker.getDailyRequestCount("gemini-2.5-flash", connId), 1);
  } finally {
    releaseRefresh();
    globalThis.fetch = originalFetch;
  }
});

test("R2 [P1-1b]: pre-send transformRequest and assertOutboundUrlAllowed failures release quota slots, while post-send fetch rejection keeps slot consumed", async () => {
  const originalFetch = globalThis.fetch;
  const originalTransform = DefaultExecutor.prototype.transformRequest;
  const originalBuildUrl = DefaultExecutor.prototype.buildUrl;

  let fetchCalls = 0;
  let fetchShouldThrow = false;
  globalThis.fetch = async () => {
    fetchCalls += 1;
    if (fetchShouldThrow) {
      throw Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
    }
    return makeGeminiOkResponse(15);
  };

  try {
    // 1. Pre-send transformRequest throw releases slot
    const connTransform = "conn-p1-1b-transform";
    let failTransformOnce = true;
    DefaultExecutor.prototype.transformRequest = function (model, body, stream, credentials) {
      if (failTransformOnce) {
        failTransformOnce = false;
        throw new Error("synthetic pre-send transform failure");
      }
      return originalTransform.call(this, model, body, stream, credentials);
    };

    const transformFailRes = await handleChatCore(
      buildGeminiChatOptions({
        connectionId: connTransform,
        rateLimitOverrides: { rpm: 1, rpd: 1 },
      })
    );
    assert.equal(transformFailRes.success, false);
    assert.equal(fetchCalls, 0, "transformRequest failure must not invoke fetch");
    assert.equal(tracker.getMinuteRequestCount("gemini-2.5-flash", connTransform), 0);
    assert.equal(tracker.getDailyRequestCount("gemini-2.5-flash", connTransform), 0);

    const transformNextRes = await handleChatCore(
      buildGeminiChatOptions({
        connectionId: connTransform,
        rateLimitOverrides: { rpm: 1, rpd: 1 },
      })
    );
    assert.equal(
      transformNextRes.success,
      true,
      "next request must succeed after transform release"
    );
    assert.equal(transformNextRes.response.status, 200);
    assert.equal(fetchCalls, 1);
    assert.equal(tracker.getMinuteRequestCount("gemini-2.5-flash", connTransform), 1);
    assert.equal(tracker.getDailyRequestCount("gemini-2.5-flash", connTransform), 1);

    // 2. Pre-send assertOutboundUrlAllowed SSRF rejection releases slot
    DefaultExecutor.prototype.transformRequest = originalTransform;
    fetchCalls = 0;
    const connSsrf = "conn-p1-1b-ssrf";
    let returnMetadataUrlOnce = true;
    DefaultExecutor.prototype.buildUrl = function (model, stream, urlIndex, credentials) {
      if (returnMetadataUrlOnce) {
        returnMetadataUrlOnce = false;
        return "http://169.254.169.254/latest/meta-data/gemini";
      }
      return originalBuildUrl.call(this, model, stream, urlIndex, credentials);
    };

    const ssrfFailRes = await handleChatCore(
      buildGeminiChatOptions({
        connectionId: connSsrf,
        rateLimitOverrides: { rpm: 1, rpd: 1 },
      })
    );
    assert.equal(ssrfFailRes.success, false);
    assert.equal(fetchCalls, 0, "assertOutboundUrlAllowed rejection must not invoke fetch");
    assert.equal(tracker.getMinuteRequestCount("gemini-2.5-flash", connSsrf), 0);
    assert.equal(tracker.getDailyRequestCount("gemini-2.5-flash", connSsrf), 0);

    const ssrfNextRes = await handleChatCore(
      buildGeminiChatOptions({
        connectionId: connSsrf,
        rateLimitOverrides: { rpm: 1, rpd: 1 },
      })
    );
    assert.equal(ssrfNextRes.success, true, "next request must succeed after SSRF guard release");
    assert.equal(ssrfNextRes.response.status, 200);
    assert.equal(fetchCalls, 1);
    assert.equal(tracker.getMinuteRequestCount("gemini-2.5-flash", connSsrf), 1);
    assert.equal(tracker.getDailyRequestCount("gemini-2.5-flash", connSsrf), 1);

    // 3. Post-send control: fetch() itself rejects with ECONNRESET -> slot remains consumed (1)
    DefaultExecutor.prototype.buildUrl = originalBuildUrl;
    fetchCalls = 0;
    fetchShouldThrow = true;
    const connPostSend = "conn-p1-1b-postsend";

    const netFailRes = await handleChatCore({
      ...buildGeminiChatOptions({
        connectionId: connPostSend,
        rateLimitOverrides: { rpm: 1, rpd: 1 },
      }),
      skipUpstreamRetry: true,
    });
    assert.equal(netFailRes.success, false);
    assert.equal(fetchCalls, 1, "fetch must have been called once");
    assert.equal(
      tracker.getMinuteRequestCount("gemini-2.5-flash", connPostSend),
      1,
      "post-send fetch rejection must keep RPM slot consumed"
    );
    assert.equal(
      tracker.getDailyRequestCount("gemini-2.5-flash", connPostSend),
      1,
      "post-send fetch rejection must keep RPD slot consumed"
    );

    fetchShouldThrow = false;
    const blockedAfterPostSend = await handleChatCore(
      buildGeminiChatOptions({
        connectionId: connPostSend,
        rateLimitOverrides: { rpm: 1, rpd: 1 },
      })
    );
    assert.equal(blockedAfterPostSend.success, false);
    assert.equal(blockedAfterPostSend.status, 429);
    assert.equal(blockedAfterPostSend.errorCode, "GEMINI_RPD_EXHAUSTED");
    assert.equal(
      fetchCalls,
      1,
      "subsequent request must be rejected locally without calling fetch"
    );
  } finally {
    DefaultExecutor.prototype.transformRequest = originalTransform;
    DefaultExecutor.prototype.buildUrl = originalBuildUrl;
    globalThis.fetch = originalFetch;
  }
});

test("R2 [P1-2a]: stream recovery on truncated 200 SSE Gemini stream cannot reopen upstream when RPM=1 or RPD=1", async () => {
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = async () => {
    fetchCalls += 1;
    return fetchCalls === 1 ? makeTruncatedGeminiSseResponse() : makeCompleteGeminiSseResponse();
  };

  const recoverySettings = {
    resilienceSettings: { streamRecovery: { enabled: true } },
  };

  try {
    // 1. Exhausted RPM=1 blocks stream recovery reopen
    const connRpm = "conn-p1-2a-rpm";
    const rpmRes = await handleChatCore({
      ...buildGeminiChatOptions({
        connectionId: connRpm,
        stream: true,
        rateLimitOverrides: { rpm: 1, rpd: 10 },
      }),
      cachedSettings: recoverySettings,
    });
    assert.equal(rpmRes.success, true);
    assert.equal(rpmRes.response.status, 200);
    await rpmRes.response.text();
    assert.equal(fetchCalls, 1, "RPM=1 must prevent stream recovery from reopening upstream");
    assert.equal(tracker.getMinuteRequestCount("gemini-2.5-flash", connRpm), 1);
    assert.equal(tracker.getDailyRequestCount("gemini-2.5-flash", connRpm), 1);

    // 2. Exhausted RPD=1 blocks stream recovery reopen (even with high RPM)
    fetchCalls = 0;
    const connRpd = "conn-p1-2a-rpd";
    const rpdRes = await handleChatCore({
      ...buildGeminiChatOptions({
        connectionId: connRpd,
        stream: true,
        rateLimitOverrides: { rpm: 10, rpd: 1 },
      }),
      cachedSettings: recoverySettings,
    });
    assert.equal(rpdRes.success, true);
    assert.equal(rpdRes.response.status, 200);
    await rpdRes.response.text();
    assert.equal(fetchCalls, 1, "RPD=1 must prevent stream recovery from reopening upstream");
    assert.equal(tracker.getMinuteRequestCount("gemini-2.5-flash", connRpd), 1);
    assert.equal(tracker.getDailyRequestCount("gemini-2.5-flash", connRpd), 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("R2 [P1-2b]: stream recovery with rpm=2,rpd=2 reopens once, accounts 2 requests, and releases slot on recovery pre-send failure", async () => {
  const originalFetch = globalThis.fetch;
  const originalTransform = DefaultExecutor.prototype.transformRequest;
  const recoverySettings = {
    resilienceSettings: { streamRecovery: { enabled: true } },
  };

  let fetchCalls = 0;
  globalThis.fetch = async () => {
    fetchCalls += 1;
    return fetchCalls === 1 ? makeTruncatedGeminiSseResponse() : makeCompleteGeminiSseResponse();
  };

  try {
    // 1. rpm: 2, rpd: 2 allows one stream recovery reopen and accounts both requests
    const connOk = "conn-p1-2b-ok";
    const res = await handleChatCore({
      ...buildGeminiChatOptions({
        connectionId: connOk,
        stream: true,
        rateLimitOverrides: { rpm: 2, rpd: 2 },
      }),
      cachedSettings: recoverySettings,
    });
    assert.equal(res.success, true);
    assert.equal(res.response.status, 200);
    const bodyText = await res.response.text();
    assert.match(bodyText, /RECOVERED/, "recovered stream content should reach client");
    assert.equal(fetchCalls, 2, "stream recovery should reopen upstream exactly once");
    assert.equal(tracker.getMinuteRequestCount("gemini-2.5-flash", connOk), 2);
    assert.equal(tracker.getDailyRequestCount("gemini-2.5-flash", connOk), 2);

    // Next request on the same connection must be blocked with 429
    const thirdRes = await handleChatCore(
      buildGeminiChatOptions({
        connectionId: connOk,
        stream: false,
        rateLimitOverrides: { rpm: 2, rpd: 2 },
      })
    );
    assert.equal(thirdRes.success, false);
    assert.equal(thirdRes.status, 429);
    assert.equal(thirdRes.errorCode, "GEMINI_RPD_EXHAUSTED");
    assert.equal(fetchCalls, 2, "3rd request must be blocked locally without calling fetch");

    // 2. If the stream recovery attempt fails pre-send before fetch(), slot #2 is released cleanly
    fetchCalls = 0;
    const connPreSend = "conn-p1-2b-presend";
    let transformCallCount = 0;
    DefaultExecutor.prototype.transformRequest = function (model, body, stream, credentials) {
      transformCallCount += 1;
      if (transformCallCount === 2) {
        throw new Error("synthetic pre-send failure during stream recovery");
      }
      return originalTransform.call(this, model, body, stream, credentials);
    };

    const preSendRes = await handleChatCore({
      ...buildGeminiChatOptions({
        connectionId: connPreSend,
        stream: true,
        rateLimitOverrides: { rpm: 2, rpd: 2 },
      }),
      cachedSettings: recoverySettings,
    });
    assert.equal(preSendRes.success, true);
    await preSendRes.response.text();
    assert.equal(fetchCalls, 1, "failed pre-send recovery must not invoke a 2nd fetch");
    assert.equal(
      tracker.getMinuteRequestCount("gemini-2.5-flash", connPreSend),
      1,
      "pre-send failure during stream recovery must release reserved RPM slot back to 1"
    );
    assert.equal(
      tracker.getDailyRequestCount("gemini-2.5-flash", connPreSend),
      1,
      "pre-send failure during stream recovery must release reserved RPD slot back to 1"
    );
  } finally {
    DefaultExecutor.prototype.transformRequest = originalTransform;
    globalThis.fetch = originalFetch;
  }
});

test("R2 [P1-2c]: reactive 401/403 OAuth token-refresh retry leg enforces Gemini pre-dispatch limits and releases pre-send failures", async () => {
  const originalFetch = globalThis.fetch;
  const originalTransform = DefaultExecutor.prototype.transformRequest;

  const futureIso = new Date(Date.now() + 3600_000).toISOString();
  const buildOAuthChatOpts = (
    connId: string,
    refreshToken: string,
    rateLimitOverrides: Record<string, number>
  ) => {
    const body = {
      model: "gemini-2.5-flash",
      messages: [{ role: "user", content: "oauth reactive retry" }],
      stream: false,
    };
    return {
      body,
      modelInfo: { provider: "gemini", model: "gemini-2.5-flash", extendedContext: false },
      credentials: {
        accessToken: `ya29.stale-${connId}`,
        refreshToken,
        expiresAt: futureIso,
        connectionId: connId,
        rateLimitOverrides,
        providerSpecificData: { forceStream: false, tier: "free" },
      },
      connectionId: connId,
      clientRawRequest: {
        endpoint: "/v1/chat/completions",
        body,
        headers: new Headers({ accept: "application/json" }),
      },
      userAgent: "unit-test",
      log: silentLog,
    };
  };

  try {
    // 1. rpm: 1 -> initial 401 refreshes token, but retry leg is blocked with trusted 429 GEMINI_RPM_EXHAUSTED
    const connBlocked = "conn-p1-2c-blocked";
    let refreshCalls = 0;
    let generateCalls = 0;
    globalThis.fetch = async (input) => {
      const url = String(input);
      if (url.includes("oauth2.googleapis.com/token")) {
        refreshCalls += 1;
        return Response.json({
          access_token: "ya29.fresh-blocked",
          expires_in: 3600,
        });
      }
      generateCalls += 1;
      return new Response(
        JSON.stringify({
          error: { code: 401, message: "Invalid Credentials", status: "UNAUTHENTICATED" },
        }),
        { status: 401, headers: { "content-type": "application/json" } }
      );
    };

    const blockedRes = await handleChatCore(
      buildOAuthChatOpts(connBlocked, "1//refresh-p1-2c-blocked", { rpm: 1 })
    );
    assert.equal(refreshCalls, 1, "OAuth token refresh should run after 401");
    assert.equal(
      generateCalls,
      1,
      "RPM=1 must block the reactive retry leg from dispatching a 2nd generateContent"
    );
    assert.equal(blockedRes.success, false);
    assert.equal(blockedRes.status, 429);
    assert.equal(blockedRes.errorCode, "GEMINI_RPM_EXHAUSTED");
    assert.notEqual(
      getTrustedGeminiPreDispatchResponse(blockedRes.response),
      null,
      "blocked reactive retry leg must return trusted Gemini pre-dispatch 429 provenance"
    );
    assert.equal(tracker.getMinuteRequestCount("gemini-2.5-flash", connBlocked), 1);
    assert.equal(tracker.getDailyRequestCount("gemini-2.5-flash", connBlocked), 1);

    // 2. rpm: 2, rpd: 2 -> initial 401 refreshes token, retry dispatches with fresh token and succeeds (RPM=2, RPD=2)
    const connOk = "conn-p1-2c-ok";
    refreshCalls = 0;
    generateCalls = 0;
    const seenAuthHeaders: string[] = [];
    globalThis.fetch = async (input, init = {}) => {
      const url = String(input);
      if (url.includes("oauth2.googleapis.com/token")) {
        refreshCalls += 1;
        return Response.json({
          access_token: "ya29.fresh-ok",
          expires_in: 3600,
        });
      }
      generateCalls += 1;
      const hdrs = new Headers(init.headers as HeadersInit);
      seenAuthHeaders.push(hdrs.get("authorization") || "");
      if (generateCalls === 1) {
        return new Response(
          JSON.stringify({
            error: { code: 401, message: "Invalid Credentials", status: "UNAUTHENTICATED" },
          }),
          { status: 401, headers: { "content-type": "application/json" } }
        );
      }
      return makeGeminiOkResponse(25);
    };

    const okRes = await handleChatCore(
      buildOAuthChatOpts(connOk, "1//refresh-p1-2c-ok", { rpm: 2, rpd: 2 })
    );
    assert.equal(refreshCalls, 1);
    assert.equal(generateCalls, 2, "reactive retry leg must dispatch with refreshed token");
    assert.deepEqual(seenAuthHeaders, [`Bearer ya29.stale-${connOk}`, "Bearer ya29.fresh-ok"]);
    assert.equal(okRes.success, true);
    assert.equal(okRes.response.status, 200);
    assert.equal(tracker.getMinuteRequestCount("gemini-2.5-flash", connOk), 2);
    assert.equal(tracker.getDailyRequestCount("gemini-2.5-flash", connOk), 2);

    // 3. Pre-send failure on the reactive retry leg releases slot #2 back to 1
    const connPreSend = "conn-p1-2c-presend";
    refreshCalls = 0;
    generateCalls = 0;
    let transformCallCount = 0;
    DefaultExecutor.prototype.transformRequest = function (model, body, stream, credentials) {
      transformCallCount += 1;
      if (transformCallCount === 2) {
        throw new Error("synthetic pre-send failure on 401 retry leg");
      }
      return originalTransform.call(this, model, body, stream, credentials);
    };
    globalThis.fetch = async (input) => {
      const url = String(input);
      if (url.includes("oauth2.googleapis.com/token")) {
        refreshCalls += 1;
        return Response.json({
          access_token: "ya29.fresh-presend",
          expires_in: 3600,
        });
      }
      generateCalls += 1;
      return new Response(
        JSON.stringify({
          error: { code: 401, message: "Invalid Credentials", status: "UNAUTHENTICATED" },
        }),
        { status: 401, headers: { "content-type": "application/json" } }
      );
    };

    const preSendRes = await handleChatCore(
      buildOAuthChatOpts(connPreSend, "1//refresh-p1-2c-presend", { rpm: 2, rpd: 2 })
    );
    assert.equal(refreshCalls, 1);
    assert.equal(
      generateCalls,
      1,
      "pre-send failure on retry leg must not invoke 2nd generateContent"
    );
    assert.equal(preSendRes.success, false);
    assert.equal(
      tracker.getMinuteRequestCount("gemini-2.5-flash", connPreSend),
      1,
      "pre-send failure on reactive retry leg must release RPM slot #2 back to 1"
    );
    assert.equal(
      tracker.getDailyRequestCount("gemini-2.5-flash", connPreSend),
      1,
      "pre-send failure on reactive retry leg must release RPD slot #2 back to 1"
    );
  } finally {
    DefaultExecutor.prototype.transformRequest = originalTransform;
    globalThis.fetch = originalFetch;
  }
});
