// gemini-cli 504 reliability:
//   A — an upstream pre-output timeout (cooldown skipped by shouldSkipConnDisable)
//       strikes the connection and the sticky pin (2 strikes evict). Combo / forced /
//       emergency paths return the typed 504 for combo failover; a standalone request
//       rotates to at most one peer and surfaces the original 504 if none is available.
//       Local queue/execution timeouts and client aborts never strike or rotate.
//   B — rolling per-connection timeout strikes demote stalled accounts to the tail of
//       prompt-cache-affinity orderings and out of the protected first slot. Only a
//       pre-first-byte combo target timeout strikes; a completion timeout does not.
//   C — low/medium thinking gets a +6s first-byte bonus; an idle (30s-10min) pooled
//       connection inside a combo gives a small non-thinking prompt a short pooled
//       attempt plus a fresh-socket retry; thinking/large prompts keep one attempt (≤24s).
//   D — Gemini 3 "minimal" thinking is kept only on models that accept it and clamped
//       to "low" elsewhere (MINIMAL is a 400 on 3.7/3.8 Flash and Pro).

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-gemini-cli-504-"));
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.API_KEY_SECRET = process.env.API_KEY_SECRET || "gemini-cli-504-test-secret";

const core = await import("../../src/lib/db/core.ts");
const affinityDb = await import("../../src/lib/db/sessionAccountAffinity.ts");
const pin = await import("../../src/sse/services/sessionAffinityPin.ts");
const { shouldSkipConnDisable, isUpstreamPreOutputTimeoutResult } =
  await import("../../open-sse/services/combo/comboPredicates.ts");
const comboModule = await import("../../open-sse/services/combo.ts");
const { markLocalRateLimitError, markTrustedLocalRateLimitResponse } =
  await import("../../open-sse/services/rateLimitManager/errors.ts");
const {
  MAX_TIMEOUT_ONLY_ROTATIONS,
  createTimeoutEvictionResponseHolder,
  decidePostDispatchTimeoutAction,
} = await import("../../src/sse/handlers/postDispatchTimeoutAction.ts");
const health = await import("../../open-sse/services/combo/connectionTimeoutHealth.ts");
const { applyPromptCacheAffinity } =
  await import("../../open-sse/services/combo/promptCacheAffinity.ts");
const { protectFirstTarget } = await import("../../open-sse/services/combo/targetResolution.ts");
const { buildTargetTimeoutRunner } =
  await import("../../open-sse/services/combo/targetTimeoutRunner.ts");
const { recordComboTargetSelectedConnection, disarmComboTargetTimeout } =
  await import("../../open-sse/services/combo/comboAbortReasons.ts");
const { runMemoryPressureEvictors } = await import("../../open-sse/utils/heapPressure.ts");
const { computeAdaptiveGeminiCliFirstByteTimeoutMs, GeminiCliFirstByteTimeoutError } =
  await import("../../open-sse/executors/geminiCliFirstByte.ts");
const {
  GeminiCliExecutor,
  recordGeminiCliUpstreamCompletion,
  resetGeminiCliConnectionIdleMapForTests,
  resolveGeminiCliFirstByteBudget,
} = await import("../../open-sse/executors/geminiCli.ts");
const { handleReasoningParameters, supportsGemini3MinimalThinking } =
  await import("../../open-sse/translator/request/geminiCli.ts");
import type { ResolvedComboTarget } from "../../open-sse/services/combo/types.ts";

const SESSION = "session-gemini-504";
const STALLED = "conn-stalled";
const HEALTHY = "conn-healthy";
const TTL = 30 * 60_000;

test.beforeEach(() => {
  core.resetDbInstance();
  pin.resetSessionAffinityTimeoutStrikesForTests();
  health.resetConnectionTimeoutHealthForTests();
  resetGeminiCliConnectionIdleMapForTests();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  fs.mkdirSync(TEST_DATA_DIR, { recursive: true });
});

test.after(() => {
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

// ── Fix A ──────────────────────────────────────────────────────────────────

// The exact failed result chatCore builds from a GeminiCliFirstByteTimeoutError
// (name "TimeoutError" → 504 tagged upstream_timeout).
const firstByteTimeoutResult = () => ({
  status: 504,
  errorType: "upstream_timeout",
  errorCode: "GEMINI_CLI_FIRST_BYTE_TIMEOUT",
  error: new GeminiCliFirstByteTimeoutError([], 12_000).message,
});

test("A: first-byte 504 skips the cooldown yet is a timeout-eviction result", () => {
  const result = firstByteTimeoutResult();
  assert.equal(
    shouldSkipConnDisable(result, false, false, "gemini-cli"),
    true,
    "credentials must not be cooled down for our own deadline"
  );
  assert.equal(pin.isTimeoutEvictionResult(result), true);
  assert.equal(pin.isTimeoutEvictionResult({ ...result, status: 499 }), false);
  assert.equal(pin.isTimeoutEvictionResult({ status: 524 }), true);
});

test("A: two consecutive first-byte 504s evict the sticky pin; success resets the count", () => {
  affinityDb.upsertSessionAccountAffinity(SESSION, "gemini-cli", STALLED, Date.now(), TTL);

  assert.deepEqual(pin.recordSessionAffinityTimeoutStrike(SESSION, "gemini-cli", STALLED), {
    strikes: 1,
    evicted: false,
  });
  pin.clearSessionAffinityTimeoutStrikes(SESSION, "gemini-cli", STALLED);
  assert.equal(pin.recordSessionAffinityTimeoutStrike(SESSION, "gemini-cli", STALLED).strikes, 1);
  assert.equal(
    affinityDb.getSessionAccountAffinity(SESSION, "gemini-cli", TTL)?.connectionId,
    STALLED,
    "1 strike keeps the pin"
  );

  assert.deepEqual(pin.recordSessionAffinityTimeoutStrike(SESSION, "gemini-cli", STALLED), {
    strikes: 2,
    evicted: true,
  });
  assert.equal(affinityDb.getSessionAccountAffinity(SESSION, "gemini-cli", TTL), null);
});

test("A: isUpstreamPreOutputTimeoutResult accepts provider pre-output timeouts only", () => {
  const result = firstByteTimeoutResult();
  assert.equal(comboModule.isUpstreamPreOutputTimeoutResult, isUpstreamPreOutputTimeoutResult);
  assert.equal(isUpstreamPreOutputTimeoutResult(result, "gemini-cli"), true);
  // Code match alone qualifies (case-insensitive), incl. antigravity's pre-response deadline.
  assert.equal(
    isUpstreamPreOutputTimeoutResult(
      { status: 504, errorCode: "ANTIGRAVITY_PRE_RESPONSE_TIMEOUT" },
      "antigravity"
    ),
    true
  );
  assert.equal(
    isUpstreamPreOutputTimeoutResult(
      { status: 504, errorCode: "gemini_cli_first_byte_timeout" },
      "gemini-cli"
    ),
    true
  );

  assert.equal(isUpstreamPreOutputTimeoutResult(null, "gemini-cli"), false);
  assert.equal(isUpstreamPreOutputTimeoutResult({ status: 504 }, "gemini-cli"), false);
  // antigravity is excluded from isSelfInflictedUpstreamTimeout without its typed code.
  assert.equal(
    isUpstreamPreOutputTimeoutResult({ status: 504, errorType: "upstream_timeout" }, "antigravity"),
    false
  );
  // Client aborts.
  assert.equal(isUpstreamPreOutputTimeoutResult({ ...result, status: 499 }, "gemini-cli"), false);
  assert.equal(
    isUpstreamPreOutputTimeoutResult({ ...result, errorCode: "client_disconnected" }, "gemini-cli"),
    false
  );
  assert.equal(
    isUpstreamPreOutputTimeoutResult({ ...result, errorType: "client_disconnected" }, "gemini-cli"),
    false
  );
  // OmniRoute's own rate-limit queue / execution timeouts (code, type, or message).
  for (const code of [
    "RATE_LIMIT_EXECUTION_TIMEOUT",
    "RATE_LIMIT_QUEUE_TIMEOUT",
    "RATE_LIMIT_QUEUE_WEDGED",
  ]) {
    const local = { status: 504, errorType: "upstream_timeout" };
    assert.equal(
      isUpstreamPreOutputTimeoutResult({ ...local, errorCode: code }, "gemini-cli"),
      false,
      code
    );
    assert.equal(
      isUpstreamPreOutputTimeoutResult(
        { ...local, error: `[504]: ${code}: limiter timed out` },
        "gemini-cli"
      ),
      false,
      `${code} message`
    );
  }
  // Trusted local rate-limit response.
  const trusted = markTrustedLocalRateLimitResponse(
    new Response("{}", { status: 504 }),
    markLocalRateLimitError(new Error("local limiter"), "RATE_LIMIT_EXECUTION_TIMEOUT")
  );
  assert.equal(
    isUpstreamPreOutputTimeoutResult(
      { status: 504, errorType: "upstream_timeout", response: trusted },
      "gemini-cli"
    ),
    false
  );
});

const decide = (overrides: Partial<Parameters<typeof decidePostDispatchTimeoutAction>[0]>) =>
  decidePostDispatchTimeoutAction({
    shouldFallback: false,
    upstreamPreOutputTimeout: true,
    timeoutEviction: true,
    hasSessionAffinityKey: true,
    isCombo: false,
    comboName: null,
    emergencyFallbackTried: false,
    hasForcedConnection: false,
    isClaude55EntitlementDenial: false,
    timeoutOnlyRotations: 0,
    ...overrides,
  });

test("A: combo / forced / emergency timeouts strike and return the 504 without rotating", () => {
  for (const overrides of [
    { isCombo: true },
    { comboName: "my-combo" },
    { emergencyFallbackTried: true },
    { hasForcedConnection: true },
    { hasForcedConnection: true, isClaude55EntitlementDenial: true },
  ]) {
    assert.deepEqual(
      decide(overrides),
      { recordConnectionStrike: true, pinAction: "timeout_strike", next: "return_timeout" },
      JSON.stringify(overrides)
    );
  }
  assert.equal(decide({ isCombo: true, hasSessionAffinityKey: false }).pinAction, null);
});

test("A: a standalone timeout rotates to exactly one peer, then returns the peer's 504", () => {
  assert.equal(MAX_TIMEOUT_ONLY_ROTATIONS, 1);
  assert.deepEqual(decide({ timeoutOnlyRotations: 0 }), {
    recordConnectionStrike: true,
    pinAction: "timeout_strike",
    next: "timeout_rotate",
  });
  assert.deepEqual(decide({ timeoutOnlyRotations: 1 }), {
    recordConnectionStrike: true,
    pinAction: "timeout_strike",
    next: "return_timeout",
  });
  assert.equal(decide({ hasSessionAffinityKey: false }).pinAction, null);
});

test("A: local rate-limit timeouts are terminal: no strike, no pin change, no rotation", () => {
  const local = {
    status: 504,
    errorType: "upstream_timeout",
    errorCode: "RATE_LIMIT_EXECUTION_TIMEOUT",
  };
  assert.equal(shouldSkipConnDisable(local, false, false, "gemini-cli"), true);
  assert.equal(pin.isTimeoutEvictionResult(local), true, "still a 504 for #6219 purposes");
  const upstreamPreOutputTimeout = isUpstreamPreOutputTimeoutResult(local, "gemini-cli");
  assert.deepEqual(
    decide({ upstreamPreOutputTimeout, timeoutEviction: pin.isTimeoutEvictionResult(local) }),
    { recordConnectionStrike: false, pinAction: null, next: "terminal" }
  );
});

test("A: the cooldown fallback path keeps #6219 strike-vs-evict semantics", () => {
  const base = { shouldFallback: true, upstreamPreOutputTimeout: false };
  assert.deepEqual(decide({ ...base, timeoutEviction: true }), {
    recordConnectionStrike: true,
    pinAction: "timeout_strike",
    next: "rotate",
  });
  assert.deepEqual(decide({ ...base, timeoutEviction: false }), {
    recordConnectionStrike: false,
    pinAction: "evict",
    next: "rotate",
  });
  // Cooled-down combo targets still rotate accounts inside chat.ts (unchanged).
  assert.equal(decide({ ...base, timeoutEviction: false, isCombo: true }).next, "rotate");
  // A forced pin never rotates, except for a Claude 5.5 entitlement denial.
  assert.equal(
    decide({ ...base, timeoutEviction: false, hasForcedConnection: true }).next,
    "terminal"
  );
  assert.equal(
    decide({ ...base, hasForcedConnection: true, isClaude55EntitlementDenial: true }).next,
    "rotate"
  );
  assert.equal(decide({ ...base, hasSessionAffinityKey: false }).pinAction, null);
  assert.deepEqual(decide({ upstreamPreOutputTimeout: false, shouldFallback: false }), {
    recordConnectionStrike: false,
    pinAction: null,
    next: "terminal",
  });
});

test("A: an exhausted peer pool surfaces the held 504; a selected peer cancels it", async () => {
  const timeout504 = () =>
    new Response(JSON.stringify({ error: { code: "GEMINI_CLI_FIRST_BYTE_TIMEOUT" } }), {
      status: 504,
      headers: { "X-OmniRoute-Selected-Connection-Id": STALLED },
    });

  // No peer: take() returns the original response untouched (status, header, body).
  const exhausted = createTimeoutEvictionResponseHolder();
  const original = timeout504();
  exhausted.hold(original);
  assert.equal(exhausted.pending, true);
  const surfaced = exhausted.take();
  assert.equal(surfaced, original);
  assert.equal(surfaced?.status, 504);
  assert.equal(surfaced?.headers.get("X-OmniRoute-Selected-Connection-Id"), STALLED);
  assert.match(await surfaced!.text(), /GEMINI_CLI_FIRST_BYTE_TIMEOUT/);
  assert.equal(exhausted.pending, false);
  assert.equal(exhausted.take(), null, "a no-credentials exit without a held 504 is unchanged");

  // Peer selected: the held body is cancelled and can no longer be returned.
  const superseded = createTimeoutEvictionResponseHolder();
  const held = timeout504();
  superseded.hold(held);
  superseded.discard();
  assert.equal(superseded.take(), null);
  await assert.rejects(held.text(), "cancelled body is no longer readable");
  superseded.discard(); // idempotent
});

// ── Fix B ──────────────────────────────────────────────────────────────────

test("B: strikes demote at 2, clear on success, and decay after 5 minutes", () => {
  const t0 = 1_000_000;
  assert.equal(health.recordConnectionTimeoutStrike(STALLED, t0), 1);
  assert.equal(health.isConnectionTimeoutDemoted(STALLED, 2, t0), false);
  assert.equal(health.recordConnectionTimeoutStrike(STALLED, t0 + 1_000), 2);
  assert.equal(health.isConnectionTimeoutDemoted(STALLED, 2, t0 + 1_000), true);
  assert.equal(health.isConnectionTimeoutDemoted(HEALTHY, 2, t0 + 1_000), false);
  assert.equal(health.isConnectionTimeoutDemoted(null), false);

  // Decay: quiet for > 5min drops the entry and restarts the count.
  assert.equal(health.isConnectionTimeoutDemoted(STALLED, 2, t0 + 1_000 + 5 * 60_000 + 1), false);
  assert.equal(health.recordConnectionTimeoutStrike(STALLED, t0 + 400_000), 1);

  health.recordConnectionTimeoutStrike(STALLED, t0 + 400_001);
  assert.equal(health.isConnectionTimeoutDemoted(STALLED, 2, t0 + 400_001), true);
  health.clearConnectionTimeoutStrikes(STALLED);
  assert.equal(health.isConnectionTimeoutDemoted(STALLED, 2, t0 + 400_001), false);
});

test("B: strike table is bounded and shed by the heap-pressure evictor", () => {
  for (let i = 0; i < 1100; i++) health.recordConnectionTimeoutStrike(`c${i}`);
  health.recordConnectionTimeoutStrike("c1099");
  assert.equal(health.isConnectionTimeoutDemoted("c1099"), true);
  // The oldest entries were evicted FIFO (a fresh strike would restart at 1).
  assert.equal(health.recordConnectionTimeoutStrike("c0"), 1);

  runMemoryPressureEvictors();
  assert.equal(health.isConnectionTimeoutDemoted("c1099"), false);
});

function geminiTarget(executionKey: string, connectionId: string | null): ResolvedComboTarget {
  return {
    kind: "model",
    stepId: executionKey.split("@")[0],
    executionKey,
    modelStr: "gemini-cli/gemini-3.8-flash",
    provider: "gemini-cli",
    providerId: connectionId,
    connectionId,
    weight: 1,
    label: null,
  } as ResolvedComboTarget;
}

const body = { prompt_cache_key: "stable-key" };
const ids = ["acc-a", "acc-b", "acc-c", "acc-d"];
const clones = () => ids.map((id) => geminiTarget(`step-1@${id}`, id));
const demote = (id: string) => {
  health.recordConnectionTimeoutStrike(id);
  health.recordConnectionTimeoutStrike(id);
};

for (const scope of ["model", "global"] as const) {
  test(`B: ${scope}-scope affinity demotes stalled accounts to the tail, then recovers`, () => {
    const baseline = applyPromptCacheAffinity(clones(), body, true, scope).targets.map(
      (t) => t.connectionId
    );
    const [winner, runnerUp] = baseline;

    demote(winner!);
    const demoted = applyPromptCacheAffinity(clones(), body, true, scope).targets.map(
      (t) => t.connectionId
    );
    assert.equal(demoted.length, ids.length, "demoted targets are never dropped");
    assert.equal(demoted[0], runnerUp, "the next healthy account takes the head");
    assert.equal(demoted.at(-1), winner, "the stalled account becomes the backstop");
    assert.deepEqual(
      demoted.slice(0, -1),
      baseline.filter((id) => id !== winner),
      "healthy tier keeps its affinity order"
    );

    health.clearConnectionTimeoutStrikes(winner!); // 200 OK
    assert.deepEqual(
      applyPromptCacheAffinity(clones(), body, true, scope).targets.map((t) => t.connectionId),
      baseline
    );
  });
}

test("B: protectFirstTarget prefers a non-demoted clone of an unpinned step", () => {
  const ordered = clones();
  const unpinned = geminiTarget("step-1", null);
  demote("acc-a");
  assert.equal(protectFirstTarget(ordered, unpinned)[0].connectionId, "acc-b");

  for (const id of ids) demote(id);
  assert.equal(
    protectFirstTarget(ordered, unpinned)[0].connectionId,
    "acc-a",
    "all demoted: falls back to the first match"
  );

  // A pinned step is an operator instruction: it keeps its exact target.
  const pinned = ordered[0];
  assert.equal(protectFirstTarget(ordered, pinned)[0], pinned);
  assert.equal(protectFirstTarget([], unpinned)[0], unpinned);
});

test("B: a combo target timeout strikes the connection that actually stalled", async () => {
  const runner = buildTargetTimeoutRunner({
    handleSingleModel: (_b, _model, target) => {
      recordComboTargetSelectedConnection(target?.modelAbortSignal, STALLED);
      return new Promise<Response>(() => {});
    },
    comboTargetTimeoutMs: 20,
    log: { info() {}, warn() {}, error() {}, debug() {} } as never,
  });
  for (let i = 0; i < 2; i++) {
    const res = await runner({ stream: true }, "gemini-cli/gemini-3.8-flash");
    assert.equal(res.status, 504);
    assert.equal(res.headers.get("X-OmniRoute-Selected-Connection-Id"), STALLED);
  }
  assert.equal(health.isConnectionTimeoutDemoted(STALLED), true);
});

const silentLog = { info() {}, warn() {}, error() {}, debug() {} } as never;

test("B: a non-streaming completion timeout after first byte never strikes", async () => {
  const runner = buildTargetTimeoutRunner({
    handleSingleModel: (_b, _model, target) => {
      recordComboTargetSelectedConnection(target?.modelAbortSignal, STALLED);
      // First byte arrived: the startup timer is disarmed; completion then stalls.
      disarmComboTargetTimeout(target?.modelAbortSignal);
      return new Promise<Response>(() => {});
    },
    comboTargetTimeoutMs: 1_000,
    comboNonStreamingTargetTimeoutMs: 20,
    log: silentLog,
  });
  for (let i = 0; i < 2; i++) {
    const res = await runner({ stream: false }, "gemini-cli/gemini-3.8-flash");
    assert.equal(res.status, 504);
    assert.equal(res.headers.get("X-OmniRoute-Selected-Connection-Id"), STALLED);
  }
  assert.equal(health.isConnectionTimeoutDemoted(STALLED), false);
  assert.equal(health.recordConnectionTimeoutStrike(STALLED), 1, "no strikes were recorded");
});

test("B: a pre-first-byte timeout on the non-streaming budget still strikes", async () => {
  const runner = buildTargetTimeoutRunner({
    handleSingleModel: (_b, _model, target) => {
      recordComboTargetSelectedConnection(target?.modelAbortSignal, STALLED);
      return new Promise<Response>(() => {});
    },
    comboTargetTimeoutMs: 1_000,
    comboNonStreamingTargetTimeoutMs: 20,
    log: silentLog,
  });
  for (let i = 0; i < 2; i++) {
    assert.equal((await runner({ stream: false }, "gemini-cli/gemini-3.8-flash")).status, 504);
  }
  assert.equal(health.isConnectionTimeoutDemoted(STALLED), true);
});

// ── Fix C ──────────────────────────────────────────────────────────────────

test("C: low/medium thinking adds +6s on small prompts; high keeps +8s; off adds 0", () => {
  const at = (extra: Record<string, unknown>) =>
    computeAdaptiveGeminiCliFirstByteTimeoutMs({
      baseTimeoutMs: 12_000,
      bodyByteLength: 10_000,
      ...extra,
    });
  assert.equal(at({ thinkingLevel: "low" }), 18_000);
  assert.equal(at({ thinkingLevel: "MEDIUM" }), 18_000);
  assert.equal(at({ thinkingBudget: 8_192 }), 18_000);
  assert.equal(at({ thinkingBudget: 16_383 }), 18_000);
  assert.equal(at({ thinkingLevel: "high" }), 20_000);
  assert.equal(at({ thinkingBudget: 16_384 }), 20_000);
  assert.equal(at({ thinkingBudget: -1 }), 20_000);
  assert.equal(at({}), 12_000);
  assert.equal(at({ thinkingBudget: 0 }), 12_000);
  assert.equal(at({ thinkingLevel: "minimal" }), 12_000);
  // Still capped at 26s.
  assert.equal(
    computeAdaptiveGeminiCliFirstByteTimeoutMs({
      baseTimeoutMs: 12_000,
      bodyByteLength: 1_000_000,
      thinkingLevel: "medium",
    }),
    26_000
  );
});

function withBaseTimeout(t: { after: (fn: () => void) => void }, value: string) {
  const saved = {
    timeout: process.env.GEMINI_CLI_FIRST_BYTE_TIMEOUT_MS,
    attempts: process.env.GEMINI_CLI_FIRST_BYTE_MAX_ATTEMPTS,
  };
  process.env.GEMINI_CLI_FIRST_BYTE_TIMEOUT_MS = value;
  process.env.GEMINI_CLI_FIRST_BYTE_MAX_ATTEMPTS = "3";
  t.after(() => {
    for (const [key, prev] of [
      ["GEMINI_CLI_FIRST_BYTE_TIMEOUT_MS", saved.timeout],
      ["GEMINI_CLI_FIRST_BYTE_MAX_ATTEMPTS", saved.attempts],
    ] as const) {
      if (prev === undefined) delete process.env[key];
      else process.env[key] = prev;
    }
  });
}

test("C: idle combo split applies only to small non-thinking prompts", (t) => {
  withBaseTimeout(t, "12000");
  const plain = { request: { generationConfig: {} } };
  const now = 10_000_000;
  const budget = (
    gapMs: number | null,
    payload: Record<string, unknown> = plain,
    bodyString = JSON.stringify(payload),
    skip = true
  ) => {
    resetGeminiCliConnectionIdleMapForTests();
    if (gapMs !== null) recordGeminiCliUpstreamCompletion(STALLED, now - gapMs);
    return resolveGeminiCliFirstByteBudget(payload, bodyString, skip, STALLED, now);
  };

  // Idle + no bonus → pooled 8s attempt + fresh retry (8s × 1.5 = 12s) in a 20s budget.
  assert.deepEqual(budget(30_000), { timeoutMs: 8_000, maxAttempts: 2, totalBudgetMs: 20_000 });
  assert.deepEqual(budget(600_000), { timeoutMs: 8_000, maxAttempts: 2, totalBudgetMs: 20_000 });
  // Warm, cold, and unknown connections keep one attempt in a combo.
  assert.deepEqual(budget(29_999), { timeoutMs: 12_000, maxAttempts: 1 });
  assert.deepEqual(budget(600_001), { timeoutMs: 12_000, maxAttempts: 1 });
  assert.deepEqual(budget(null), { timeoutMs: 12_000, maxAttempts: 1 });
  // Standalone traffic is untouched by the idle split.
  assert.deepEqual(budget(60_000, plain, JSON.stringify(plain), false), {
    timeoutMs: 12_000,
    maxAttempts: 3,
  });
  // Base below 12s: attempt 1 is 2/3 of the base, the retry gets a full base window.
  withBaseTimeout(t, "6000");
  assert.deepEqual(budget(60_000), { timeoutMs: 4_000, maxAttempts: 2, totalBudgetMs: 10_000 });
});

test("C: idle combo thinking / large prompts keep a single attempt capped at 24s", (t) => {
  withBaseTimeout(t, "12000");
  const now = 10_000_000;
  const thinking = (level: string) => ({
    request: { generationConfig: { thinkingConfig: { thinkingLevel: level } } },
  });
  const idleBudget = (payload: Record<string, unknown>, bodyString = JSON.stringify(payload)) => {
    resetGeminiCliConnectionIdleMapForTests();
    recordGeminiCliUpstreamCompletion(STALLED, now - 60_000);
    return resolveGeminiCliFirstByteBudget(payload, bodyString, true, STALLED, now);
  };

  assert.deepEqual(idleBudget(thinking("low")), { timeoutMs: 18_000, maxAttempts: 1 });
  assert.deepEqual(idleBudget(thinking("medium")), { timeoutMs: 18_000, maxAttempts: 1 });
  assert.deepEqual(idleBudget(thinking("high")), { timeoutMs: 20_000, maxAttempts: 1 });
  // > 40KB body with no thinking: body bonus only (12s + 2.5s), single attempt.
  assert.deepEqual(idleBudget({ request: {} }, "x".repeat(40_001)), {
    timeoutMs: 14_500,
    maxAttempts: 1,
  });
  // High thinking on a huge body would be 26s: clamped to 24s inside the combo window.
  assert.deepEqual(idleBudget(thinking("high"), "x".repeat(1_000_000)), {
    timeoutMs: 24_000,
    maxAttempts: 1,
  });
  // Off the idle window the 26s adaptive budget is unchanged.
  resetGeminiCliConnectionIdleMapForTests();
  assert.deepEqual(
    resolveGeminiCliFirstByteBudget(thinking("high"), "x".repeat(1_000_000), true, STALLED, now),
    { timeoutMs: 26_000, maxAttempts: 1 }
  );
});

function sseOk(): Response {
  const chunk = JSON.stringify({
    response: { candidates: [{ content: { parts: [{ text: "ok" }] }, finishReason: "STOP" }] },
  });
  return new Response(new TextEncoder().encode(`data: ${chunk}\n\n`), {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  });
}

function hang(init: RequestInit): Promise<Response> {
  return new Promise((_resolve, reject) => {
    init.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
  });
}

test("C: an idle combo connection retries a pre-header stall once on a fresh attempt", async (t) => {
  withBaseTimeout(t, "60");
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  const dispatchers: unknown[] = [];
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    dispatchers.push((init as { dispatcher?: unknown })?.dispatcher);
    return dispatchers.length === 1 ? hang(init ?? {}) : sseOk();
  }) as typeof fetch;

  // gemini-3.5-flash accepts MINIMAL, so reasoning "none" carries no thinking bonus
  // and the idle split applies.
  const run = () =>
    new GeminiCliExecutor().execute({
      model: "gemini-3.5-flash",
      body: { messages: [{ role: "user", content: "hi" }], reasoning_effort: "none" },
      stream: false,
      credentials: { apiKey: "k", projectId: "test-proj", connectionId: STALLED },
      signal: null,
      skipUpstreamRetry: true,
      log: null,
    } as never);

  recordGeminiCliUpstreamCompletion(STALLED, Date.now() - 45_000);
  const result = (await run()) as { response: Response };
  assert.equal(result.response.status, 200);
  assert.equal(dispatchers.length, 2, "one pooled attempt plus one fresh retry");
  assert.equal(dispatchers[0], undefined, "attempt 1 stays on the pooled dispatcher");

  // The success just refreshed the idle clock: the connection is warm again,
  // so a stall now burns the single combo attempt and surfaces for failover.
  dispatchers.length = 0;
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    dispatchers.push((init as { dispatcher?: unknown })?.dispatcher);
    return hang(init ?? {});
  }) as typeof fetch;
  await assert.rejects(run(), (err: unknown) => err instanceof GeminiCliFirstByteTimeoutError);
  assert.equal(dispatchers.length, 1);
});

// ── Fix D ──────────────────────────────────────────────────────────────────

test("D: supportsGemini3MinimalThinking matches Gemini 3 Flash minimal-thinking support", () => {
  for (const model of [
    "gemini-3-flash",
    "gemini-3-flash-preview",
    "gemini-3.0-flash",
    "gemini-3.5-flash",
    "gemini-3.6-flash",
    "gemini-3.5-flash-lite",
    "gemini-3.1-flash-lite",
    "gemini-3.1-flash-image",
    "gemini-3.1-flash-lite-image",
    "gemini-flash-lite-latest",
    "models/gemini-3.5-flash",
    "GEMINI-3.5-FLASH:thinking",
  ]) {
    assert.equal(supportsGemini3MinimalThinking(model), true, model);
  }
  for (const model of [
    "gemini-3.7-flash",
    "gemini-3.8-flash",
    "gemini-3.8-flash-preview",
    "gemini-flash-latest",
    "gemini-3-pro-preview",
    "gemini-3.1-pro-preview",
    "gemini-3-pro-image",
    "gemini-3.15-flash",
  ]) {
    assert.equal(supportsGemini3MinimalThinking(model), false, model);
  }
});

test('D: "none" / "minimal" keep MINIMAL only where supported, else clamp to "low"', () => {
  const level = (model: string, payload: Record<string, unknown>) =>
    handleReasoningParameters(payload, model)?.thinkingLevel;
  for (const model of ["gemini-3.5-flash", "gemini-3.1-flash-lite", "gemini-3-flash"]) {
    for (const effort of ["none", "disable", "off", "minimal"]) {
      assert.equal(level(model, { reasoning_effort: effort }), "minimal", `${model} ${effort}`);
    }
    assert.equal(level(model, { thinking: { type: "disabled" } }), "minimal", model);
  }
  for (const model of ["gemini-3.8-flash", "gemini-3.7-flash", "gemini-3-pro-preview"]) {
    for (const effort of ["none", "disable", "off", "minimal"]) {
      assert.equal(level(model, { reasoning_effort: effort }), "low", `${model} ${effort}`);
    }
  }
  // Gemini 2.5 still fully disables thinking.
  assert.deepEqual(handleReasoningParameters({ reasoning_effort: "none" }, "gemini-2.5-flash"), {
    thinkingBudget: 0,
    include_thoughts: false,
  });
});

test("D: a MINIMAL env default is clamped on Flash models that reject it", (t) => {
  const saved = process.env.GEMINI_CLI_DEFAULT_FLASH_THINKING_LEVEL;
  process.env.GEMINI_CLI_DEFAULT_FLASH_THINKING_LEVEL = "minimal";
  t.after(() => {
    if (saved === undefined) delete process.env.GEMINI_CLI_DEFAULT_FLASH_THINKING_LEVEL;
    else process.env.GEMINI_CLI_DEFAULT_FLASH_THINKING_LEVEL = saved;
  });
  assert.equal(handleReasoningParameters({}, "gemini-3.5-flash")?.thinkingLevel, "minimal");
  assert.equal(handleReasoningParameters({}, "gemini-3.1-flash-lite")?.thinkingLevel, "minimal");
  assert.equal(handleReasoningParameters({}, "gemini-3.8-flash")?.thinkingLevel, "low");
  assert.equal(handleReasoningParameters({}, "gemini-3.8-flash:thinking")?.thinkingLevel, "high");
});

test("D: client thinkingConfig passthrough clamps MINIMAL without mutating the input", () => {
  const upper = { thinkingLevel: "MINIMAL", includeThoughts: true };
  const clamped = handleReasoningParameters({ thinkingConfig: upper }, "gemini-3.8-flash");
  assert.deepEqual(clamped, { thinkingLevel: "LOW", includeThoughts: true });
  assert.notEqual(clamped, upper);
  assert.equal(upper.thinkingLevel, "MINIMAL", "caller object untouched");

  const snake = { thinking_level: "minimal" };
  assert.deepEqual(
    handleReasoningParameters(
      { generationConfig: { thinkingConfig: snake } },
      "gemini-3-pro-preview"
    ),
    { thinking_level: "low" }
  );
  assert.equal(snake.thinking_level, "minimal");

  // Supported models and non-minimal levels pass through by identity.
  const supported = { thinkingLevel: "MINIMAL" };
  assert.equal(
    handleReasoningParameters({ thinkingConfig: supported }, "gemini-3.5-flash"),
    supported
  );
  const high = { thinkingLevel: "high" };
  assert.equal(handleReasoningParameters({ thinkingConfig: high }, "gemini-3.8-flash"), high);
  const budget = { thinkingBudget: 0 };
  assert.equal(handleReasoningParameters({ thinkingConfig: budget }, "gemini-2.5-flash"), budget);
});
