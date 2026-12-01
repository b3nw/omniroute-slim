import test from "node:test";
import assert from "node:assert/strict";
import fs, { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import * as tracker from "../../open-sse/services/geminiRateLimitTracker.ts";
import {
  getModelLimits,
  getModelRpm,
  getModelRpd,
  getModelTpm,
  incrementDailyRequestCount,
  getDailyRequestCount,
  incrementMinuteRequestCount,
  getMinuteRequestCount,
  incrementRequestCount,
  incrementTokenUsage,
  getMinuteTokenCount,
  isRpmExhausted,
  isRpdExhausted,
  isTpmExhausted,
  isMinuteRateExhausted,
  isGeminiTpmEnforcementEnabled,
  setGeminiTpmEnforcementEnabled,
  classifyGeminiQuotaMetricFromText,
  resetCounters,
} from "../../open-sse/services/geminiRateLimitTracker.ts";
import { EMBEDDING_PROVIDERS } from "../../open-sse/config/embeddingRegistry.ts";
import { REGISTRY } from "../../open-sse/config/providers/index.ts";

const INITIAL_TPM_ENFORCEMENT_ENABLED = isGeminiTpmEnforcementEnabled();

process.env.APP_LOG_TO_FILE ||= "false";
let createdDataDir: string | null = null;
if (!process.env.DATA_DIR) {
  createdDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-gemini-free-tier-"));
  process.env.DATA_DIR = createdDataDir;
}

const core = await import("../../src/lib/db/core.ts");
const { handleChatCore } = await import("../../open-sse/handlers/chatCore.ts");

interface RateLimitFixtureEntry {
  rpm: number;
  rpd: number;
  tpm: number;
}

const RATE_LIMITS_URL = new URL("../../open-sse/config/geminiRateLimits.json", import.meta.url);
const rateLimitsFixture = JSON.parse(readFileSync(RATE_LIMITS_URL, "utf8")) as Record<
  string,
  RateLimitFixtureEntry
>;

function getModelLimitsFromNamespace(): ((modelId: string) => RateLimitFixtureEntry) | undefined {
  const mod = tracker as {
    getModelLimits?: (modelId: string) => RateLimitFixtureEntry;
  };
  return mod.getModelLimits;
}

test.beforeEach(() => {
  setGeminiTpmEnforcementEnabled(false);
  resetCounters();
});

test.after(() => {
  setGeminiTpmEnforcementEnabled(false);
  resetCounters();
  core.resetDbInstance();
  if (createdDataDir) {
    fs.rmSync(createdDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

// ── Static fixture: exact in-scope AI Studio free-tier limits ────────────────

const EXPECTED_IN_SCOPE_MODELS: ReadonlyArray<readonly [string, RateLimitFixtureEntry]> = [
  ["gemini-decision-1", { rpm: 200, tpm: 50000, rpd: 10000 }],
  ["gemini-3.5-flash-lite", { rpm: 15, tpm: 250000, rpd: 500 }],
  ["gemini-3.1-flash-lite", { rpm: 15, tpm: 250000, rpd: 500 }],
  ["gemma-4-26b-it", { rpm: 30, tpm: 16000, rpd: 14400 }],
  ["gemma-4-31b-it", { rpm: 30, tpm: 16000, rpd: 14400 }],
  ["gemma-4-26b-a4b-it", { rpm: 30, tpm: 16000, rpd: 14400 }],
  ["gemini-embedding-2", { rpm: 100, tpm: 30000, rpd: 1000 }],
  ["gemini-embedding-2-preview", { rpm: 100, tpm: 30000, rpd: 1000 }],
  ["gemini-embedding-001", { rpm: 100, tpm: 30000, rpd: 1000 }],
];

test("geminiRateLimits.json contains exact in-scope free-tier limits", () => {
  for (const [modelId, expected] of EXPECTED_IN_SCOPE_MODELS) {
    assert.deepEqual(rateLimitsFixture[modelId], expected, `fixture entry mismatch for ${modelId}`);
  }
});

test("Gemma 4 entries fix the rpm: 16000 copy-paste bug to rpm: 30", () => {
  for (const modelId of ["gemma-4-26b-it", "gemma-4-31b-it", "gemma-4-26b-a4b-it"]) {
    const entry = rateLimitsFixture[modelId];
    assert.ok(entry, `missing fixture entry for ${modelId}`);
    assert.notEqual(entry.rpm, 16000, `${modelId} must not carry stale rpm: 16000`);
    assert.equal(entry.rpm, 30, `${modelId} rpm must be 30`);
    assert.equal(entry.tpm, 16000, `${modelId} tpm must be 16000`);
    assert.equal(entry.rpd, 14400, `${modelId} rpd must be 14400`);
  }
});

// ── Cross-checks against live provider & embedding registries ────────────────

test("every gemini model in EMBEDDING_PROVIDERS.gemini.models has 100/30000/1000 limits", () => {
  const embeddingModels = EMBEDDING_PROVIDERS.gemini?.models ?? [];
  assert.ok(embeddingModels.length >= 3, "expected at least 3 Gemini embedding models in registry");

  for (const model of embeddingModels) {
    assert.deepEqual(
      rateLimitsFixture[model.id],
      { rpm: 100, tpm: 30000, rpd: 1000 },
      `embedding registry model ${model.id} missing or mismatched in geminiRateLimits.json`
    );
    assert.equal(getModelRpm(model.id), 100);
    assert.equal(getModelTpm(model.id), 30000);
    assert.equal(getModelRpd(model.id), 1000);
    assert.equal(getModelRpm(`gemini/${model.id}`), 100);
    assert.equal(getModelTpm(`gemini/${model.id}`), 30000);
    assert.equal(getModelRpd(`gemini/${model.id}`), 1000);
  }
});

test("every gemma-4-* model in REGISTRY.gemini.models resolves to 30/16000/14400", () => {
  const gemma4Models = (REGISTRY.gemini?.models ?? []).filter((m) => m.id.startsWith("gemma-4-"));
  assert.ok(gemma4Models.length >= 2, "expected Gemma 4 models in REGISTRY.gemini.models");

  for (const model of gemma4Models) {
    assert.deepEqual(
      rateLimitsFixture[model.id],
      { rpm: 30, tpm: 16000, rpd: 14400 },
      `REGISTRY.gemini model ${model.id} missing or mismatched in geminiRateLimits.json`
    );
    assert.equal(getModelRpm(model.id), 30);
    assert.equal(getModelTpm(model.id), 16000);
    assert.equal(getModelRpd(model.id), 14400);
    assert.equal(getModelRpm(`gemini/${model.id}`), 30);
    assert.equal(getModelTpm(`gemini/${model.id}`), 16000);
    assert.equal(getModelRpd(`gemini/${model.id}`), 14400);
  }
});

// ── Out-of-scope guards & preserved legacy entries ───────────────────────────

test("zero out-of-scope Antigravity/Live/Native-Audio/Grounding/Lyria keys exist and Lyria resolves to 0/0/0", () => {
  const forbiddenPattern = /(antigravity|live|native-audio|grounding|lyria)/i;
  const violatingKeys = Object.keys(rateLimitsFixture).filter((key) => forbiddenPattern.test(key));
  assert.deepEqual(
    violatingKeys,
    [],
    `out-of-scope keys must not be present in geminiRateLimits.json: ${violatingKeys.join(", ")}`
  );

  assert.equal(rateLimitsFixture["lyria-3-clip"], undefined);
  assert.equal(rateLimitsFixture["lyria-3-pro"], undefined);
  assert.deepEqual(getModelLimits("lyria-3-clip"), { rpm: 0, rpd: 0, tpm: 0 });
  assert.deepEqual(getModelLimits("lyria-3-pro"), { rpm: 0, rpd: 0, tpm: 0 });
});

test("existing preserved AI Studio entries remain intact", () => {
  assert.deepEqual(rateLimitsFixture["gemini-2.5-flash"], { rpm: 5, rpd: 20, tpm: 250000 });
  assert.deepEqual(rateLimitsFixture["gemini-2.5-pro"], { rpm: 0, rpd: 0, tpm: 0 });
  assert.deepEqual(rateLimitsFixture["gemini-2.5-flash-lite"], { rpm: 10, rpd: 20, tpm: 250000 });
  assert.deepEqual(rateLimitsFixture["gemini-embedding-exp-03-07"], {
    rpm: 100,
    rpd: 1000,
    tpm: 30000,
  });
  assert.deepEqual(rateLimitsFixture["gemini-embedding-exp-04-07"], {
    rpm: 100,
    rpd: 1000,
    tpm: 30000,
  });
});

// ── Typed getModelLimits helper & fallback matching ──────────────────────────

test("getModelLimits exports normalized { rpm, rpd, tpm } across exact, prefixed, and models/ spellings", () => {
  const getModelLimits = getModelLimitsFromNamespace();
  assert.equal(typeof getModelLimits, "function", "getModelLimits must be exported");

  assert.deepEqual(getModelLimits("gemini-decision-1"), { rpm: 200, rpd: 10000, tpm: 50000 });
  assert.deepEqual(getModelLimits("gemini/gemini-decision-1"), {
    rpm: 200,
    rpd: 10000,
    tpm: 50000,
  });
  assert.deepEqual(getModelLimits("models/gemini-decision-1"), {
    rpm: 200,
    rpd: 10000,
    tpm: 50000,
  });
  assert.deepEqual(getModelLimits("gemini/models/gemini-3.5-flash-lite-preview"), {
    rpm: 15,
    rpd: 500,
    tpm: 250000,
  });

  // Negative values in fixture (e.g. veo-3-generate tpm: -1) normalize to 0
  assert.deepEqual(getModelLimits("veo-3-generate"), { rpm: 0, rpd: 0, tpm: 0 });

  // Empty, whitespace, or prefix-only inputs must return all zeros
  for (const emptyInput of ["", "   ", "gemini/", "models/", "gemini/models/"]) {
    assert.deepEqual(getModelLimits(emptyInput), { rpm: 0, rpd: 0, tpm: 0 });
  }

  // Returned object must not expose internal mutable state
  const limits = getModelLimits("gemini-decision-1");
  limits.rpm = 999999;
  assert.deepEqual(getModelLimits("gemini-decision-1"), { rpm: 200, rpd: 10000, tpm: 50000 });
});

test("fallback matcher resolves -latest and -preview variants without colliding with gemini-2.5-flash-lite", () => {
  const flashLiteVariants = [
    "gemini-3.5-flash-lite-latest",
    "gemini-3.5-flash-lite-preview",
    "gemini/gemini-3.5-flash-lite-latest",
    "gemini/gemini-3.5-flash-lite-preview",
    "gemini-3.1-flash-lite-latest",
    "gemini-3.1-flash-lite-preview",
    "gemini/gemini-3.1-flash-lite-latest",
    "gemini/gemini-3.1-flash-lite-preview",
  ];

  for (const variant of flashLiteVariants) {
    assert.equal(getModelRpm(variant), 15, `expected rpm=15 for ${variant}`);
    assert.equal(getModelTpm(variant), 250000, `expected tpm=250000 for ${variant}`);
    assert.equal(getModelRpd(variant), 500, `expected rpd=500 for ${variant}`);
  }

  // Must not collide with gemini-2.5-flash-lite (10 / 250000 / 20)
  for (const v25 of [
    "gemini-2.5-flash-lite",
    "gemini/gemini-2.5-flash-lite",
    "gemini-2.5-flash-lite-latest",
    "gemini-2.5-flash-lite-preview",
    "google/gemini-2.5-flash-lite",
  ]) {
    assert.equal(getModelRpm(v25), 10, `expected rpm=10 for ${v25}`);
    assert.equal(getModelTpm(v25), 250000, `expected tpm=250000 for ${v25}`);
    assert.equal(getModelRpd(v25), 20, `expected rpd=20 for ${v25}`);
  }
});

// ── Tracker TPM / RPM / RPD consumption & exhaustion boundaries ──────────────

test("gemini-decision-1 enforces 50K TPM and 200 RPM boundaries independently", () => {
  assert.equal(getModelTpm("gemini-decision-1"), 50000);
  assert.equal(getModelRpm("gemini-decision-1"), 200);
  assert.equal(getModelRpd("gemini-decision-1"), 10000);

  incrementTokenUsage("gemini-decision-1", 49999);
  assert.equal(getMinuteTokenCount("gemini-decision-1"), 49999);
  assert.equal(isTpmExhausted("gemini-decision-1"), false);
  assert.equal(isMinuteRateExhausted("gemini-decision-1"), false);

  incrementTokenUsage("gemini/gemini-decision-1", 1);
  assert.equal(getMinuteTokenCount("gemini-decision-1"), 50000);
  assert.equal(isTpmExhausted("gemini-decision-1"), true);
  assert.equal(isMinuteRateExhausted("gemini-decision-1"), true);
  assert.equal(isRpmExhausted("gemini-decision-1"), false);
  assert.equal(isRpdExhausted("gemini-decision-1"), false);

  resetCounters();
  for (let i = 0; i < 199; i++) incrementRequestCount("gemini-decision-1");
  assert.equal(isRpmExhausted("gemini-decision-1"), false);
  incrementRequestCount("gemini-decision-1");
  assert.equal(isRpmExhausted("gemini-decision-1"), true);
  assert.equal(isMinuteRateExhausted("gemini-decision-1"), true);
  assert.equal(isRpdExhausted("gemini-decision-1"), false);
});

test("gemma-4-26b-a4b-it enforces 30 RPM, 16K TPM, and 14.4K RPD boundaries", () => {
  assert.equal(getModelRpm("gemma-4-26b-a4b-it"), 30);
  assert.equal(getModelTpm("gemma-4-26b-a4b-it"), 16000);
  assert.equal(getModelRpd("gemma-4-26b-a4b-it"), 14400);

  incrementTokenUsage("gemma-4-26b-a4b-it", 15999);
  assert.equal(getMinuteTokenCount("gemma-4-26b-a4b-it"), 15999);
  assert.equal(isTpmExhausted("gemma-4-26b-a4b-it"), false);

  incrementTokenUsage("gemma-4-26b-a4b-it", 1);
  assert.equal(isTpmExhausted("gemma-4-26b-a4b-it"), true);
  assert.equal(isMinuteRateExhausted("gemma-4-26b-a4b-it"), true);
  assert.equal(isRpmExhausted("gemma-4-26b-a4b-it"), false);

  resetCounters();
  for (let i = 0; i < 29; i++) incrementRequestCount("gemma-4-26b-a4b-it");
  assert.equal(isRpmExhausted("gemma-4-26b-a4b-it"), false);
  incrementRequestCount("gemma-4-26b-a4b-it");
  assert.equal(isRpmExhausted("gemma-4-26b-a4b-it"), true);
  assert.equal(isMinuteRateExhausted("gemma-4-26b-a4b-it"), true);
  assert.equal(isRpdExhausted("gemma-4-26b-a4b-it"), false);
});

test("gemma-4-31b-it trips RPM exhaustion at exactly 30 requests (not 16000)", () => {
  for (let i = 0; i < 29; i++) incrementRequestCount("gemma-4-31b-it");
  assert.equal(isRpmExhausted("gemma-4-31b-it"), false);
  assert.equal(isMinuteRateExhausted("gemma-4-31b-it"), false);

  incrementRequestCount("gemma-4-31b-it");
  assert.equal(isRpmExhausted("gemma-4-31b-it"), true);
  assert.equal(isMinuteRateExhausted("gemma-4-31b-it"), true);
  assert.equal(isRpdExhausted("gemma-4-31b-it"), false);
});

test("gemini-embedding-2 enforces 30K TPM exhaustion boundary", () => {
  assert.equal(getModelTpm("gemini-embedding-2"), 30000);

  incrementTokenUsage("gemini-embedding-2", 29999);
  assert.equal(getMinuteTokenCount("gemini-embedding-2"), 29999);
  assert.equal(isTpmExhausted("gemini-embedding-2"), false);
  assert.equal(isMinuteRateExhausted("gemini-embedding-2"), false);

  incrementTokenUsage("gemini/gemini-embedding-2", 1);
  assert.equal(getMinuteTokenCount("gemini-embedding-2"), 30000);
  assert.equal(isTpmExhausted("gemini-embedding-2"), true);
  assert.equal(isMinuteRateExhausted("gemini-embedding-2"), true);
  assert.equal(isRpmExhausted("gemini-embedding-2"), false);
  assert.equal(isRpdExhausted("gemini-embedding-2"), false);
});

test("gemini-3.5-flash-lite-preview enforces 250K TPM and 15 RPM boundaries via fallback", () => {
  assert.equal(getModelTpm("gemini-3.5-flash-lite-preview"), 250000);

  incrementTokenUsage("gemini-3.5-flash-lite-preview", 249999);
  assert.equal(getMinuteTokenCount("gemini-3.5-flash-lite-preview"), 249999);
  assert.equal(isTpmExhausted("gemini-3.5-flash-lite-preview"), false);

  incrementTokenUsage("gemini-3.5-flash-lite-preview", 1);
  assert.equal(isTpmExhausted("gemini-3.5-flash-lite-preview"), true);
  assert.equal(isMinuteRateExhausted("gemini-3.5-flash-lite-preview"), true);

  resetCounters();
  for (let i = 0; i < 14; i++) incrementRequestCount("gemini-3.5-flash-lite-preview");
  assert.equal(isRpmExhausted("gemini-3.5-flash-lite-preview"), false);
  incrementRequestCount("gemini-3.5-flash-lite-preview");
  assert.equal(isRpmExhausted("gemini-3.5-flash-lite-preview"), true);
  assert.equal(isRpdExhausted("gemini-3.5-flash-lite-preview"), false);
});

test("classifyGeminiQuotaMetricFromText distinguishes tpm, rpm, rpd, and unrelated errors", () => {
  assert.equal(
    classifyGeminiQuotaMetricFromText(
      "Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_input_token_count, limit: 16000"
    ),
    "tpm"
  );
  assert.equal(
    classifyGeminiQuotaMetricFromText(
      "Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_requests, limit: 30"
    ),
    "rpm"
  );
  assert.equal(
    classifyGeminiQuotaMetricFromText(
      "Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_requests_per_day, limit: 500"
    ),
    "rpd"
  );
  assert.equal(classifyGeminiQuotaMetricFromText("Resource has been exhausted."), null);
});

// ── Negative controls: unknown models and removed Live API IDs ───────────────

test("unknown models and removed Live API IDs return 0 limits and never trigger exhaustion", () => {
  const negativeModels = [
    "gemini/fake-model-not-in-list",
    "gemini/unknown-model",
    "totally-unknown-model-latest",
    "gemini-3.5-live-translate",
    "gemini-3.5-live-translate-preview",
    "gemini-2.5-flash-native-audio-dialog",
    "gemini-3-flash-live",
  ];

  const getModelLimits = getModelLimitsFromNamespace();
  for (const modelId of negativeModels) {
    assert.equal(getModelRpm(modelId), 0, `expected rpm=0 for ${modelId}`);
    assert.equal(getModelTpm(modelId), 0, `expected tpm=0 for ${modelId}`);
    assert.equal(getModelRpd(modelId), 0, `expected rpd=0 for ${modelId}`);
    if (getModelLimits) {
      assert.deepEqual(getModelLimits(modelId), { rpm: 0, rpd: 0, tpm: 0 });
    }

    for (let i = 0; i < 50; i++) incrementRequestCount(modelId);
    incrementTokenUsage(modelId, 2_000_000);

    assert.equal(isRpmExhausted(modelId), false, `expected isRpmExhausted=false for ${modelId}`);
    assert.equal(isTpmExhausted(modelId), false, `expected isTpmExhausted=false for ${modelId}`);
    assert.equal(isRpdExhausted(modelId), false, `expected isRpdExhausted=false for ${modelId}`);
    assert.equal(
      isMinuteRateExhausted(modelId),
      false,
      `expected isMinuteRateExhausted=false for ${modelId}`
    );
  }
});

// ── R2 P2 #1: Unified counter key normalization & empty/prefix-only no-ops ───

test("all 6 counter helpers unify bare, gemini/, models/, and gemini/models/ spellings across RPD/RPM/TPM", () => {
  const spellings = [
    "gemini-2.5-flash",
    "gemini/gemini-2.5-flash",
    "models/gemini-2.5-flash",
    "gemini/models/gemini-2.5-flash",
    "  models/gemini-2.5-flash  ",
  ];

  // RPD parity (gemini-2.5-flash RPD = 20)
  incrementDailyRequestCount("models/gemini-2.5-flash");
  incrementDailyRequestCount("gemini/models/gemini-2.5-flash");
  incrementDailyRequestCount("gemini/gemini-2.5-flash");
  incrementDailyRequestCount("  gemini-2.5-flash  ");
  for (const spelling of spellings) {
    assert.equal(getDailyRequestCount(spelling), 4, `RPD count mismatch for ${spelling}`);
    assert.equal(isRpdExhausted(spelling), false);
  }
  for (let i = 0; i < 16; i++) {
    incrementDailyRequestCount(i % 2 === 0 ? "models/gemini-2.5-flash" : "gemini-2.5-flash");
  }
  for (const spelling of spellings) {
    assert.equal(getDailyRequestCount(spelling), 20, `RPD threshold mismatch for ${spelling}`);
    assert.equal(isRpdExhausted(spelling), true, `RPD exhaustion mismatch for ${spelling}`);
  }

  // RPM parity (gemini-2.5-flash RPM = 5)
  incrementMinuteRequestCount("models/gemini-2.5-flash");
  incrementMinuteRequestCount("gemini/models/gemini-2.5-flash");
  incrementMinuteRequestCount("gemini/gemini-2.5-flash");
  incrementMinuteRequestCount("gemini-2.5-flash");
  for (const spelling of spellings) {
    assert.equal(getMinuteRequestCount(spelling), 4, `RPM count mismatch for ${spelling}`);
    assert.equal(isRpmExhausted(spelling), false);
  }
  incrementMinuteRequestCount("  gemini/models/gemini-2.5-flash  ");
  for (const spelling of spellings) {
    assert.equal(getMinuteRequestCount(spelling), 5, `RPM threshold mismatch for ${spelling}`);
    assert.equal(isRpmExhausted(spelling), true, `RPM exhaustion mismatch for ${spelling}`);
  }

  // TPM parity (gemini-2.5-flash TPM = 250000)
  incrementTokenUsage("models/gemini-2.5-flash", 100_000);
  incrementTokenUsage("gemini/models/gemini-2.5-flash", 100_000);
  incrementTokenUsage("gemini/gemini-2.5-flash", 49_999);
  for (const spelling of spellings) {
    assert.equal(getMinuteTokenCount(spelling), 249_999, `TPM count mismatch for ${spelling}`);
    assert.equal(isTpmExhausted(spelling), false);
  }
  incrementTokenUsage("  models/gemini-2.5-flash  ", 1);
  for (const spelling of spellings) {
    assert.equal(getMinuteTokenCount(spelling), 250_000, `TPM threshold mismatch for ${spelling}`);
    assert.equal(isTpmExhausted(spelling), true, `TPM exhaustion mismatch for ${spelling}`);
  }

  // Bare -> models/ RPM exhaustion parity (gemini-3.5-flash-lite-preview RPM = 15)
  for (let i = 0; i < 15; i++) {
    incrementRequestCount("gemini-3.5-flash-lite-preview");
  }
  assert.equal(getMinuteRequestCount("models/gemini-3.5-flash-lite-preview"), 15);
  assert.equal(isRpmExhausted("models/gemini-3.5-flash-lite-preview"), true);
});

test("all 6 counter helpers no-op and return 0 on empty or prefix-only model IDs", () => {
  const emptyOrPrefixOnly = [
    "",
    "   ",
    "gemini/",
    "models/",
    "gemini/models/",
    "  gemini/  models/  ",
    null as unknown as string,
    undefined as unknown as string,
  ];

  for (const invalidId of emptyOrPrefixOnly) {
    incrementDailyRequestCount(invalidId);
    incrementMinuteRequestCount(invalidId);
    incrementTokenUsage(invalidId, 50_000);
    incrementRequestCount(invalidId);

    assert.equal(getDailyRequestCount(invalidId), 0, `expected RPD=0 for ${String(invalidId)}`);
    assert.equal(getMinuteRequestCount(invalidId), 0, `expected RPM=0 for ${String(invalidId)}`);
    assert.equal(getMinuteTokenCount(invalidId), 0, `expected TPM=0 for ${String(invalidId)}`);
    assert.equal(isRpdExhausted(invalidId), false);
    assert.equal(isRpmExhausted(invalidId), false);
    assert.equal(isTpmExhausted(invalidId), false);
  }
});

// ── R2 P3 #1: Slash-boundary guard on provider-prefixed fallback lookup ──────

test("lookupEntry requires a '/' boundary for provider-prefixed matching and rejects fragments", () => {
  const getModelLimits = getModelLimitsFromNamespace();
  assert.equal(typeof getModelLimits, "function", "getModelLimits must be exported");

  const falsePositives = [
    "flash",
    "pro",
    "it",
    "preview",
    "lite",
    "not-gemini-2.5-flash",
    "not-gemini-2.5-flash-latest",
    "not-gemini-2.5-flash-preview",
    "custom-gemma-4-31b-it",
    "google/not-gemini-2.5-flash",
  ];

  for (const modelId of falsePositives) {
    assert.deepEqual(
      getModelLimits(modelId),
      { rpm: 0, rpd: 0, tpm: 0 },
      `expected 0/0/0 for non-matching model ID ${modelId}`
    );
    assert.equal(getModelRpm(modelId), 0);
    assert.equal(getModelRpd(modelId), 0);
    assert.equal(getModelTpm(modelId), 0);
  }

  // Legitimate slash-delimited provider prefixes continue to resolve
  assert.deepEqual(getModelLimits("google/gemini-2.5-flash"), {
    rpm: 5,
    rpd: 20,
    tpm: 250000,
  });
  assert.deepEqual(getModelLimits("openrouter/google/gemini-3.5-flash-lite-preview"), {
    rpm: 15,
    rpd: 500,
    tpm: 250000,
  });
});

// ── R2 P2 #2: Pre-dispatch TPM gate opt-in (disabled by default until Phase C)

const silentLog = { debug() {}, info() {}, warn() {}, error() {} };

function buildGeminiChatCoreOptions() {
  const body = {
    model: "gemini-3.5-flash-lite",
    messages: [{ role: "user", content: "hi" }],
    stream: false,
  };
  return {
    body,
    modelInfo: { provider: "gemini", model: "gemini-3.5-flash-lite", extendedContext: false },
    credentials: {
      apiKey: "AIza-test",
      providerSpecificData: {
        forceStream: false,
        freeTier: true,
        baseUrl: "https://gemini-tpm-gate.example.test/v1beta/models",
      },
    },
    clientRawRequest: {
      endpoint: "/v1/chat/completions",
      body,
      headers: new Headers({ accept: "application/json" }),
    },
    userAgent: "unit-test",
    log: silentLog,
  };
}

test("isGeminiTpmEnforcementEnabled defaults to true in Phase C and respects runtime disable", () => {
  assert.equal(INITIAL_TPM_ENFORCEMENT_ENABLED, true);
  assert.equal(isGeminiTpmEnforcementEnabled(), false); // disabled in beforeEach for legacy tests below
});

test("handleChatCore allows Gemini requests through when TPM is exhausted and pre-dispatch gate is disabled (default)", async () => {
  incrementTokenUsage("gemini-3.5-flash-lite", 250_000);
  assert.equal(isTpmExhausted("gemini-3.5-flash-lite"), true);
  assert.equal(isGeminiTpmEnforcementEnabled(), false);

  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = async () => {
    fetchCalls += 1;
    return new Response(
      JSON.stringify({
        candidates: [
          {
            content: { parts: [{ text: "ok" }] },
            finishReason: "STOP",
          },
        ],
        usageMetadata: {
          promptTokenCount: 1,
          candidatesTokenCount: 1,
          totalTokenCount: 2,
        },
      }),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  };

  try {
    const result = await handleChatCore(buildGeminiChatCoreOptions());
    assert.equal(fetchCalls, 1);
    assert.equal(result.success, true);
    assert.equal(result.response?.status, 200);
    await result.response?.text();
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("handleChatCore rejects exhausted Gemini TPM with 429 GEMINI_TPM_EXHAUSTED when explicitly enabled", async () => {
  incrementTokenUsage("gemini-3.5-flash-lite", 250_000);
  assert.equal(isTpmExhausted("gemini-3.5-flash-lite"), true);

  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = async () => {
    fetchCalls += 1;
    throw new Error("fetch must not be called when pre-dispatch TPM gate rejects");
  };

  try {
    setGeminiTpmEnforcementEnabled(true);
    assert.equal(isGeminiTpmEnforcementEnabled(), true);

    const result = await handleChatCore(buildGeminiChatCoreOptions());
    assert.equal(fetchCalls, 0);
    assert.equal(result.success, false);
    assert.equal(result.status, 429);
    assert.equal(result.errorCode, "GEMINI_TPM_EXHAUSTED");
  } finally {
    setGeminiTpmEnforcementEnabled(false);
    globalThis.fetch = originalFetch;
  }
});
