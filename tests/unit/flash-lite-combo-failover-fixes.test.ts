import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";

// Regression guard for the flash-lite combo failover incident. A stream:false combo
// over gemini / antigravity flash-lite targets returned client 499s and hung traces:
//   1. The plain `gemini` registry entry did not force upstream SSE, so a slow
//      generateContent call could not hand off to nonStreamingTargetTimeoutMs.
//   2. AntigravityExecutor.collectStreamToResponse never disarmed the combo startup
//      timer on first SSE data, raced reads against the deadline only (not the request
//      signal), and returned a partial 200 on abort / mid-stream errors.
//   3. Prompt-cache affinity expanded every step into one clone per account with no cap
//      (a 5-step combo over multi-account pools became dozens of targets).
//   4. comboTimeoutMs (loop safety timer) aborts surfaced as a client 499
//      ("Client disconnected"), the target saw "hedge-cancelled", and the decision
//      trace stayed terminal=null.

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-flash-lite-failover-"));
const ORIGINAL_DATA_DIR = process.env.DATA_DIR;
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.API_KEY_SECRET = process.env.API_KEY_SECRET || "flash-lite-failover-test-secret";

const core = await import("../../src/lib/db/core.ts");
const providersDb = await import("../../src/lib/db/providers.ts");
const { AntigravityExecutor } = await import("../../open-sse/executors/antigravity.ts");
const { collectAntigravityStreamToResponse } =
  await import("../../open-sse/executors/antigravity/sseCollect.ts");
const {
  COMBO_GLOBAL_TIMEOUT_REASON,
  COMBO_HEDGE_CANCELLED_REASON,
  abortForComboGlobalTimeout,
  isComboGlobalTimeoutAbort,
  isComboSelfAbort,
  registerComboTargetTimeoutDisarm,
  resolveParentAbortReason,
} = await import("../../open-sse/services/combo/comboAbortReasons.ts");
const { buildTargetTimeoutRunner } =
  await import("../../open-sse/services/combo/targetTimeoutRunner.ts");
const { REGISTRY } = await import("../../open-sse/config/providers/index.ts");
const { handleChatCore } = await import("../../open-sse/handlers/chatCore.ts");
const {
  applyPromptCacheAffinity,
  expandPromptCacheAffinityTargets,
  expandPromptCacheAffinityTargetsFromConnections,
} = await import("../../open-sse/services/combo/promptCacheAffinity.ts");
const { resolvePromptCacheAffinityMaxPerTarget } =
  await import("../../open-sse/services/comboConfig.ts");
const { comboRuntimeConfigSchema } = await import("../../src/shared/validation/schemas/combo.ts");
const { resolveComboTargetPipeline } =
  await import("../../open-sse/services/combo/targetResolution.ts");
const { handleComboChat } = await import("../../open-sse/services/combo.ts");
const { getComboTrace, resetComboTraceStore } =
  await import("../../open-sse/services/combo/decisionTrace.ts");
const { saveModelsDevCapabilities } = await import("../../src/lib/modelsDevSync.ts");
const {
  __setStickinessConnectionFetcherForTests,
  __setStickinessHeadroomFetcherForTests,
  __setStickinessQuotaCheckerForTests,
  clearAllStickyBindings,
  deriveMessageHash,
  recordStickyBinding,
} = await import("../../open-sse/services/combo/sessionStickiness.ts");

const encoder = new TextEncoder();
const originalFetch = globalThis.fetch;

test.after(() => {
  globalThis.fetch = originalFetch;
  core.resetDbInstance();
  if (ORIGINAL_DATA_DIR === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = ORIGINAL_DATA_DIR;
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function createLog() {
  const entries: Array<{ level: string; tag: string; msg: string }> = [];
  const push = (level: string) => (tag: string, msg: unknown) =>
    entries.push({ level, tag, msg: String(msg) });
  return {
    info: push("info"),
    warn: push("warn"),
    error: push("error"),
    debug: push("debug"),
    entries,
  };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// ── Fix 1: gemini registry forceStream ──────────────────────────────────────

const GEMINI_SSE = `data: ${JSON.stringify({
  candidates: [{ content: { role: "model", parts: [{ text: "OK" }] }, finishReason: "STOP" }],
  usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 1, totalTokenCount: 4 },
})}\n\n`;
const GEMINI_JSON = JSON.stringify({
  candidates: [{ content: { role: "model", parts: [{ text: "OK" }] }, finishReason: "STOP" }],
  usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 1, totalTokenCount: 4 },
});

async function invokeGeminiChatCore(providerSpecificData: Record<string, unknown>) {
  const calls: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    calls.push(url);
    return url.includes("streamGenerateContent")
      ? new Response(GEMINI_SSE, { status: 200, headers: { "Content-Type": "text/event-stream" } })
      : new Response(GEMINI_JSON, { status: 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  const body = {
    model: "gemini/gemini-3.5-flash-lite",
    stream: false,
    messages: [{ role: "user", content: "Say OK" }],
  };
  try {
    const result = await handleChatCore({
      body: structuredClone(body),
      modelInfo: { provider: "gemini", model: "gemini-3.5-flash-lite", extendedContext: false },
      credentials: { apiKey: "test-gemini-key", providerSpecificData },
      log: { debug() {}, info() {}, warn() {}, error() {} },
      clientRawRequest: {
        endpoint: "/v1/chat/completions",
        body: structuredClone(body),
        headers: new Headers({ accept: "application/json" }),
      },
      connectionId: null,
      apiKeyInfo: null,
      userAgent: "unit-test",
      isCombo: false,
      comboStrategy: null,
      onCredentialsRefreshed: null,
      onRequestSuccess: null,
    } as never);
    return { result, url: calls.at(-1) };
  } finally {
    globalThis.fetch = originalFetch;
  }
}

test("Fix 1: gemini registry entry forces upstream SSE", () => {
  assert.equal(REGISTRY.gemini.forceStream, true);
});

test("Fix 1: gemini stream:false → upstream streamGenerateContent, JSON reassembled for client", async () => {
  const { result, url } = await invokeGeminiChatCore({});
  assert.match(String(url), /:streamGenerateContent\?alt=sse$/);
  assert.equal(result.success, true);
  assert.match(result.response.headers.get("content-type") || "", /application\/json/);
  const json = await result.response.json();
  assert.equal(json.choices[0].message.content, "OK");
});

test("Fix 1: providerSpecificData.forceStream=false on the connection still opts out", async () => {
  const { result, url } = await invokeGeminiChatCore({ forceStream: false });
  assert.match(String(url), /:generateContent$/);
  assert.equal(result.success, true);
  const json = await result.response.json();
  assert.equal(json.choices[0].message.content, "OK");
});

// ── Fix 2: AntigravityExecutor.collectStreamToResponse ──────────────────────

function agSseChunk(text: string, finishReason?: string) {
  return `data: ${JSON.stringify({
    response: {
      candidates: [
        {
          content: { parts: [{ text }] },
          ...(finishReason ? { finishReason } : {}),
        },
      ],
    },
  })}\n\n`;
}

function slowSseResponse(chunks: string[], delayMs: number, onChunk?: (i: number) => void) {
  let i = 0;
  const body = new ReadableStream({
    async pull(controller) {
      if (i >= chunks.length) {
        controller.close();
        return;
      }
      if (delayMs > 0) await sleep(delayMs);
      onChunk?.(i);
      controller.enqueue(encoder.encode(chunks[i++]));
    },
  });
  return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

/** Fake body whose reader is fully scripted; counts releaseLock()/cancel() calls. */
function scriptedBody(read: () => Promise<ReadableStreamReadResult<Uint8Array>>) {
  const counters = { releaseLock: 0, cancel: 0 };
  const body = {
    getReader: () => ({
      read,
      releaseLock: () => {
        counters.releaseLock += 1;
      },
    }),
    cancel: () => {
      counters.cancel += 1;
      return Promise.resolve();
    },
  };
  return { response: { body, status: 200 } as unknown as Response, counters };
}

/** Signal wrapper counting abort-listener registrations/removals (leak detector). */
function countingSignal(signal: AbortSignal) {
  const counts = { added: 0, removed: 0 };
  const add = signal.addEventListener.bind(signal);
  const remove = signal.removeEventListener.bind(signal);
  signal.addEventListener = ((type: string, fn: never, opts?: never) => {
    if (type === "abort") counts.added += 1;
    return add(type, fn, opts);
  }) as typeof signal.addEventListener;
  signal.removeEventListener = ((type: string, fn: never, opts?: never) => {
    if (type === "abort") counts.removed += 1;
    return remove(type, fn, opts);
  }) as typeof signal.removeEventListener;
  return counts;
}

test("Fix 2: first SSE data chunk disarms the combo target timeout exactly once", async () => {
  const executor = new AntigravityExecutor();
  const controller = new AbortController();
  const events: string[] = [];
  registerComboTargetTimeoutDisarm(controller.signal, () => events.push("disarm"));

  const response = slowSseResponse(
    [agSseChunk("Hel"), agSseChunk("lo"), agSseChunk("", "STOP")],
    10,
    (i) => events.push(`chunk${i}`)
  );
  const result = await executor.collectStreamToResponse(
    response,
    "gemini-3.5-flash-lite",
    "https://example.invalid/sse",
    {},
    {},
    null,
    controller.signal
  );

  assert.equal(result.response.status, 200);
  const json = await result.response.json();
  assert.equal(json.choices[0].message.content, "Hello");
  assert.equal(json.choices[0].finish_reason, "stop");
  assert.equal(events.filter((e) => e === "disarm").length, 1, "disarm must fire once");
  assert.ok(
    events.indexOf("disarm") > events.indexOf("chunk0") &&
      events.indexOf("disarm") < events.indexOf("chunk1"),
    `disarm must follow the first SSE chunk only, got ${events.join(",")}`
  );
});

test("Fix 2: a `data:` field prefix split across chunks still disarms the startup timer", async () => {
  const executor = new AntigravityExecutor();
  const controller = new AbortController();
  const events: string[] = [];
  registerComboTargetTimeoutDisarm(controller.signal, () => events.push("disarm"));

  const first = agSseChunk("split");
  const response = slowSseResponse(["da", first.slice(2), agSseChunk("", "STOP")], 5, (i) =>
    events.push(`chunk${i}`)
  );
  const result = await executor.collectStreamToResponse(
    response,
    "gemini-3.5-flash-lite",
    "u",
    {},
    {},
    null,
    controller.signal
  );

  assert.equal(result.response.status, 200);
  const json = await result.response.json();
  assert.equal(json.choices[0].message.content, "split");
  assert.deepEqual(
    events,
    ["chunk0", "chunk1", "disarm", "chunk2"],
    "disarm fires once, only after the chunk completing `data:`"
  );
});

test('Fix 2: socket error text containing "timed out" is a 502, not a partial 504', async () => {
  let reads = 0;
  const { response } = scriptedBody(() => {
    reads += 1;
    return reads === 1
      ? Promise.resolve({ done: false, value: encoder.encode(agSseChunk("part")) })
      : Promise.reject(new Error("read ETIMEDOUT: socket timed out"));
  });
  const result = await collectAntigravityStreamToResponse({
    response,
    model: "m",
    url: "u",
    headers: {},
    transformedBody: {},
    timeoutMs: 5000,
  });
  assert.equal(result.response.status, 502);
  const json = await result.response.json();
  assert.equal(json.choices, undefined);
});

test("Fix 2: per-read abort listeners are removed (no leak across a long stream)", async () => {
  const executor = new AntigravityExecutor();
  const controller = new AbortController();
  const counts = countingSignal(controller.signal);
  const chunks = Array.from({ length: 25 }, (_, i) => agSseChunk(`t${i}`));
  const result = await executor.collectStreamToResponse(
    slowSseResponse(chunks, 0),
    "m",
    "u",
    {},
    {},
    null,
    controller.signal
  );
  assert.equal(result.response.status, 200);
  assert.ok(counts.added >= 25, `expected one listener per read, got ${counts.added}`);
  assert.equal(counts.added, counts.removed, "every abort listener must be removed");
});

test("Fix 2: slow forced-SSE stream past targetTimeoutMs succeeds within nonStreamingTargetTimeoutMs", async () => {
  const executor = new AntigravityExecutor();
  const log = createLog();
  const runner = buildTargetTimeoutRunner({
    comboTargetTimeoutMs: 60,
    comboNonStreamingTargetTimeoutMs: 3000,
    log,
    handleSingleModel: async (_body, _modelStr, target) => {
      // First byte lands inside the startup window; the full body takes ~4x longer.
      const upstream = slowSseResponse(
        [agSseChunk("a"), agSseChunk("b"), agSseChunk("c"), agSseChunk("d", "STOP")],
        40
      );
      const collected = await executor.collectStreamToResponse(
        upstream,
        "gemini-3.5-flash-lite",
        "u",
        {},
        {},
        null,
        target?.modelAbortSignal ?? null
      );
      return collected.response;
    },
  });

  const response = await runner({ stream: false }, "antigravity/gemini-3.5-flash-lite");
  assert.equal(response.status, 200, "startup timer must be disarmed by the first SSE chunk");
  const json = await response.json();
  assert.equal(json.choices[0].message.content, "abcd");
  assert.ok(!log.entries.some((e) => /exceeded \d+ms/.test(e.msg)), "no timeout must fire");
});

test("Fix 2: request-signal abort wakes a stalled read immediately → 499, never throws", async () => {
  const executor = new AntigravityExecutor();
  const { response, counters } = scriptedBody(() => new Promise<never>(() => {}));
  const controller = new AbortController();
  setTimeout(() => controller.abort(new Error("client gone")), 20);

  const startedAt = Date.now();
  const result = await executor.collectStreamToResponse(
    response,
    "m",
    "u",
    {},
    {},
    null,
    controller.signal
  );
  assert.ok(Date.now() - startedAt < 2000, "abort must not wait for the collection deadline");
  assert.equal(result.response.status, 499);
  const json = await result.response.json();
  assert.ok(json.error, "499 carries an error body, not a partial completion");
  assert.equal(json.choices, undefined);
  assert.ok(counters.releaseLock >= 1, "reader must be released");
  assert.equal(counters.cancel, 1, "body must be cancelled exactly once");
});

test("Fix 2: collection deadline → 504 Gateway Timeout with finish_reason length", async () => {
  let reads = 0;
  const { response, counters } = scriptedBody(() => {
    reads += 1;
    return reads === 1
      ? Promise.resolve({ done: false, value: encoder.encode(agSseChunk("partial")) })
      : new Promise<never>(() => {});
  });
  const result = await collectAntigravityStreamToResponse({
    response,
    model: "m",
    url: "u",
    headers: {},
    transformedBody: {},
    timeoutMs: 40,
  });
  assert.equal(result.response.status, 504);
  assert.equal(result.response.statusText, "Gateway Timeout");
  const json = await result.response.json();
  assert.equal(json.choices[0].finish_reason, "length");
  assert.equal(json.choices[0].message.content, "partial");
  assert.ok(counters.releaseLock >= 1);
  assert.equal(counters.cancel, 1);
});

test("Fix 2: unexpected mid-stream read error → 502, never a partial 200", async () => {
  let reads = 0;
  const { response, counters } = scriptedBody(() => {
    reads += 1;
    return reads === 1
      ? Promise.resolve({ done: false, value: encoder.encode(agSseChunk("half an ans")) })
      : Promise.reject(new TypeError("terminated"));
  });
  const executor = new AntigravityExecutor();
  const result = await executor.collectStreamToResponse(response, "m", "u", {}, {}, null, null);
  assert.equal(result.response.status, 502);
  const json = await result.response.json();
  assert.match(json.error.message, /terminated unexpectedly/);
  assert.equal(json.choices, undefined);
  assert.ok(counters.releaseLock >= 1);
  assert.equal(counters.cancel, 1);
});

test("Fix 2: wrapper preserves the result shape and passes a body-less response through", async () => {
  const executor = new AntigravityExecutor();
  const bare = new Response(null, { status: 204 });
  const result = await executor.collectStreamToResponse(bare, "m", "u", { a: "1" }, { b: 2 });
  assert.equal(result.response, bare);
  assert.deepEqual(
    { url: result.url, headers: result.headers, transformedBody: result.transformedBody },
    { url: "u", headers: { a: "1" }, transformedBody: { b: 2 } }
  );
});

// ── Fix 3: promptCacheAffinityMaxPerTarget ──────────────────────────────────

function modelTarget(stepId: string, modelStr: string, provider: string) {
  return {
    kind: "model",
    stepId,
    executionKey: stepId,
    modelStr,
    provider,
    providerId: null,
    connectionId: null,
    weight: 1,
    label: null,
  } as never;
}

function baseKey(target: { executionKey: string }) {
  return target.executionKey.split("@")[0];
}

function countPerStep(targets: Array<{ executionKey: string }>) {
  const counts = new Map<string, number>();
  for (const t of targets) counts.set(baseKey(t), (counts.get(baseKey(t)) ?? 0) + 1);
  return counts;
}

const FIVE_STEPS = [
  modelTarget("s1", "pa/m1", "pa"),
  modelTarget("s2", "pb/m2", "pb"),
  modelTarget("s3", "pa/m3", "pa"),
  modelTarget("s4", "pb/m4", "pb"),
  modelTarget("s5", "pa/m5", "pa"),
];
const POOLS = new Map<string, Array<Record<string, unknown>>>([
  ["pa", [{ id: "pa-1" }, { id: "pa-2" }, { id: "pa-3" }, { id: "pa-4" }]],
  ["pb", [{ id: "pb-1" }, { id: "pb-2" }, { id: "pb-3" }]],
]);

test("Fix 3: config resolver + schema (0 = unbounded, config beats settings, clamp 1..64)", () => {
  assert.equal(resolvePromptCacheAffinityMaxPerTarget({}, {}), 0);
  assert.equal(resolvePromptCacheAffinityMaxPerTarget(null, null), 0);
  assert.equal(resolvePromptCacheAffinityMaxPerTarget({ promptCacheAffinityMaxPerTarget: 2 }), 2);
  assert.equal(
    resolvePromptCacheAffinityMaxPerTarget(
      { promptCacheAffinityMaxPerTarget: 3 },
      { promptCacheAffinityMaxPerTarget: 1 }
    ),
    3
  );
  assert.equal(
    resolvePromptCacheAffinityMaxPerTarget(
      { promptCacheAffinityMaxPerTarget: 0 },
      { promptCacheAffinityMaxPerTarget: 1 }
    ),
    1,
    "the 0 default inherited into config must not mask the settings fallback"
  );
  assert.equal(
    resolvePromptCacheAffinityMaxPerTarget({ promptCacheAffinityMaxPerTarget: 999 }),
    64
  );
  assert.equal(resolvePromptCacheAffinityMaxPerTarget({ promptCacheAffinityMaxPerTarget: -4 }), 0);
  assert.equal(resolvePromptCacheAffinityMaxPerTarget({ promptCacheAffinityMaxPerTarget: "x" }), 0);

  assert.equal(
    comboRuntimeConfigSchema.parse({ promptCacheAffinityMaxPerTarget: "2" })
      .promptCacheAffinityMaxPerTarget,
    2
  );
  assert.equal(
    comboRuntimeConfigSchema.safeParse({ promptCacheAffinityMaxPerTarget: 65 }).success,
    false
  );
  assert.equal(
    comboRuntimeConfigSchema.safeParse({ promptCacheAffinityMaxPerTarget: -1 }).success,
    false
  );
});

test("Fix 3: model scope caps clones per step to the full-pool rendezvous winners", () => {
  const expanded = expandPromptCacheAffinityTargetsFromConnections(FIVE_STEPS, POOLS);
  assert.equal(expanded.length, 18, "uncapped expansion: 3x4 + 2x3 accounts");
  const body = { prompt_cache_key: "flash-lite-session" };
  const uncapped = applyPromptCacheAffinity(expanded, body, true, "model");

  for (const cap of [1, 2]) {
    const capped = applyPromptCacheAffinity(expanded, body, true, "model", null, cap);
    assert.equal(capped.applied, true);
    assert.equal(capped.targets.length, 5 * cap, `cap=${cap} keeps ${cap} per step`);
    for (const step of ["s1", "s2", "s3", "s4", "s5"]) {
      assert.deepEqual(
        capped.targets.filter((t) => baseKey(t) === step).map((t) => t.connectionId),
        uncapped.targets
          .filter((t) => baseKey(t) === step)
          .slice(0, cap)
          .map((t) => t.connectionId),
        `cap=${cap} ${step}: top-ranked accounts from the FULL pool`
      );
    }
    assert.deepEqual(
      [...new Set(capped.targets.map(baseKey))],
      ["s1", "s2", "s3", "s4", "s5"],
      "inter-step order preserved"
    );
  }
  // Deterministic: re-running with the pool reversed picks the same winners.
  const reversed = new Map([...POOLS].map(([k, v]) => [k, [...v].reverse()]));
  const again = applyPromptCacheAffinity(
    expandPromptCacheAffinityTargetsFromConnections(FIVE_STEPS, reversed),
    body,
    true,
    "model",
    null,
    1
  );
  assert.deepEqual(
    again.targets.map((t) => t.connectionId),
    applyPromptCacheAffinity(expanded, body, true, "model", null, 1).targets.map(
      (t) => t.connectionId
    )
  );
});

test("Fix 3: capped result counts as applied even when every winner already sat at index 0", () => {
  // Find a key whose rendezvous winner for a 2-account single step is the first account,
  // so the uncapped ordering is unchanged (applied=false) — the cap must still apply.
  const step = [modelTarget("only", "pa/m1", "pa")];
  const pool = new Map([["pa", [{ id: "pa-1" }, { id: "pa-2" }]]]);
  const expanded = expandPromptCacheAffinityTargetsFromConnections(step, pool);
  let key = "";
  for (let i = 0; i < 200 && !key; i++) {
    const candidate = { prompt_cache_key: `k-${i}` };
    if (!applyPromptCacheAffinity(expanded, candidate, true, "model").applied) key = `k-${i}`;
  }
  assert.ok(key, "expected some key whose winner is already first");
  const capped = applyPromptCacheAffinity(
    expanded,
    { prompt_cache_key: key },
    true,
    "model",
    null,
    1
  );
  assert.equal(capped.applied, true, "a dropped clone must count as applied");
  assert.deepEqual(
    capped.targets.map((t) => t.connectionId),
    ["pa-1"]
  );
});

test("Fix 3: global scope keeps at most N per base model, preserving global rank order", () => {
  const expanded = expandPromptCacheAffinityTargetsFromConnections(FIVE_STEPS, POOLS);
  const body = { prompt_cache_key: "global-scope-key" };
  const uncapped = applyPromptCacheAffinity(expanded, body, true, "global");
  for (const cap of [1, 2]) {
    const capped = applyPromptCacheAffinity(expanded, body, true, "global", null, cap);
    assert.equal(capped.applied, true);
    assert.equal(capped.targets.length, 5 * cap);
    for (const count of countPerStep(capped.targets).values()) assert.equal(count, cap);
    // Capped list is an order-preserving subsequence of the uncapped global ranking.
    const rank = new Map(uncapped.targets.map((t, i) => [t, i]));
    const ranks = capped.targets.map((t) => rank.get(t) as number);
    assert.deepEqual(
      ranks,
      [...ranks].sort((a, b) => a - b)
    );
  }
  assert.equal(applyPromptCacheAffinity(expanded, body, true, "global").targets.length, 18);
});

const FL5_COMBO = {
  id: "fl5",
  name: "fl5",
  models: [
    "openai/gpt-4o",
    "anthropic/claude-3",
    "openai/gpt-4o-mini",
    "anthropic/claude-3-haiku",
    "openai/gpt-4.1",
  ],
  config: {},
};

async function runFl5Pipeline(
  config: Record<string, unknown>,
  settings: Record<string, unknown> | null,
  promptCacheKey: string | null = "pipeline-key"
) {
  const result = await resolveComboTargetPipeline({
    body: {
      ...(promptCacheKey ? { prompt_cache_key: promptCacheKey } : {}),
      messages: [{ role: "user", content: "hi" }],
    },
    combo: FL5_COMBO,
    strategy: "priority",
    config,
    settings,
    allCombos: null,
    relayOptions: null,
    signal: null,
    apiKeyAllowedConnections: null,
    log: createLog(),
    resilienceSettings: { providerCooldown: { enabled: false } },
    isModelAvailable: undefined,
    handleSingleModelWithTimeout: async () => new Response("{}"),
    buildAutoCandidates: async () => [],
  } as never);
  assert.ok(!("earlyResponse" in result));
  return (result as { orderedTargets: Array<Record<string, string>> }).orderedTargets;
}

test("Fix 3: resolveComboTargetPipeline wires promptCacheAffinityMaxPerTarget (5-step combo stays 5)", async () => {
  for (const [provider, ids] of [
    ["openai", ["oa-1", "oa-2", "oa-3"]],
    ["anthropic", ["an-1", "an-2"]],
  ] as const) {
    for (const [index, name] of ids.entries()) {
      await providersDb.createProviderConnection({
        provider,
        authType: "apikey",
        apiKey: `sk-${name}`,
        name,
        isActive: true,
        testStatus: "active",
        priority: index + 1,
      });
    }
  }
  const uncapped = await runFl5Pipeline({}, null);
  assert.equal(uncapped.length, 13, "unbounded default keeps every account clone");

  const capped1 = await runFl5Pipeline({ promptCacheAffinityMaxPerTarget: 1 }, null);
  assert.equal(capped1.length, 5);
  assert.deepEqual(
    capped1.map((t) => t.modelStr),
    FL5_COMBO.models,
    "declared priority order preserved"
  );
  for (const t of capped1) {
    assert.ok(t.connectionId, "every capped target is connection-bound");
    const winner = uncapped.find((u) => baseKey(u as never) === baseKey(t as never));
    assert.equal(t.connectionId, winner?.connectionId, "cap keeps the full-pool winner");
  }

  const capped2 = await runFl5Pipeline({}, { promptCacheAffinityMaxPerTarget: 2 });
  assert.equal(capped2.length, 3 * 2 + 2 * 2, "settings fallback caps at 2 per step");
  for (const count of countPerStep(capped2 as never).values()) assert.ok(count <= 2);
});

// Relies on the 3 openai + 2 anthropic connections created above. Connection ids are
// random UUIDs, so search for a key whose rendezvous order already matches DB priority
// for every step (uncapped applyPromptCacheAffinity reports applied=false).
test("Fix 3: unbounded model-scope affinity keeps clones when rendezvous matches DB order", async () => {
  const unbound = await runFl5Pipeline({}, { promptCacheAffinityEnabled: false });
  assert.equal(unbound.length, 5, "affinity disabled keeps the 5 unbound steps");
  assert.ok(unbound.every((t) => !t.connectionId));
  const noKey = await runFl5Pipeline({}, null, null);
  assert.deepEqual(
    noKey.map((t) => t.connectionId ?? null),
    [null, null, null, null, null],
    "no prompt cache key keeps the 5 unbound steps"
  );

  const expanded = await expandPromptCacheAffinityTargets(unbound as never);
  assert.equal(expanded.length, 13);
  let key = "";
  for (let i = 0; i < 500 && !key; i++) {
    const body = { prompt_cache_key: `db-order-${i}` };
    if (!applyPromptCacheAffinity(expanded, body, true, "model").applied) key = `db-order-${i}`;
  }
  assert.ok(key, "expected some key whose rendezvous order matches DB priority");

  const kept = await runFl5Pipeline({}, null, key);
  assert.equal(kept.length, 13, "connection-bound clones survive a no-reorder pass");
  assert.ok(kept.every((t) => t.connectionId));
  assert.deepEqual(
    kept.map((t) => t.connectionId),
    expanded.map((t) => t.connectionId),
    "clone order matches the expanded DB priority order"
  );
});

// Round-robin re-reads the target count after the cap. Relies on the 3 openai + 2 anthropic
// connections created above: 3 steps expand to 3 + 2 + 3 = 8 account clones.
const RR_MODELS = ["openai/gpt-4o", "anthropic/claude-3", "openai/gpt-4o-mini"];
const RR_CACHE_KEY = "rr-cap-key";
const RR_PROMPT = "round-robin cap";

async function runCappedRoundRobin(name: string, cap: number) {
  const log = createLog();
  const attempts: Array<{ modelStr: string; connectionId: string | null }> = [];
  const result = await handleComboChat({
    body: {
      model: name,
      prompt_cache_key: RR_CACHE_KEY,
      messages: [{ role: "user", content: RR_PROMPT }],
    },
    combo: {
      name,
      strategy: "round-robin",
      models: RR_MODELS,
      config: { maxRetries: 0, promptCacheAffinityMaxPerTarget: cap },
    },
    handleSingleModel: async (
      _body: unknown,
      modelStr: string,
      target: { connectionId?: string | null }
    ) => {
      attempts.push({ modelStr, connectionId: target?.connectionId ?? null });
      return new Response(JSON.stringify({ error: { message: "upstream boom" } }), {
        status: 500,
        headers: { "Content-Type": "application/json" },
      });
    },
    isModelAvailable: async () => true,
    log,
    settings: null,
    allCombos: null,
  } as never);
  return { result, attempts, log };
}

function assertCleanRoundRobinFailover(
  run: Awaited<ReturnType<typeof runCappedRoundRobin>>,
  expectedTargets: number
) {
  assert.ok(
    !run.log.entries.some((e) => /Unexpected error in round-robin loop/.test(e.msg)),
    "the loop must never index past the capped target list"
  );
  // A 500 exhausts that account for the rest of the request (#1731v2), so a later step on
  // the same account is skipped rather than re-attempted: every kept target is visited once.
  const skipped = run.log.entries.filter((e) => /had connection error \(#1731v2\)/.test(e.msg));
  assert.equal(
    run.attempts.length + skipped.length,
    expectedTargets,
    "every kept target is visited exactly once (attempted or #1731v2-skipped)"
  );
  assert.equal(
    new Set(run.attempts.map((a) => `${a.modelStr}|${a.connectionId}`)).size,
    run.attempts.length,
    "no target is attempted twice"
  );
  for (const a of run.attempts) assert.ok(a.connectionId, "attempts are connection-bound");
  assert.equal(run.result.status, 500, "aggregated upstream failure, not a loop crash");
}

for (const cap of [1, 2]) {
  test(`Fix 3: round-robin with promptCacheAffinityMaxPerTarget=${cap} fails over across all kept targets`, async () => {
    const run = await runCappedRoundRobin(`fl-rr-cap-${cap}`, cap);
    assertCleanRoundRobinFailover(run, RR_MODELS.length * cap);
    const json = await run.result.json();
    assert.ok(json.error, "aggregated failover error body");
    assert.doesNotMatch(String(json.error.message), /Unexpected error in round-robin combo/);
  });
}

test("Fix 3: round-robin sticky target outside the cap is prepended without overrunning the loop", async () => {
  const name = "fl-rr-cap-sticky";
  // Pick a sticky account the cap drops for the first step (openai/gpt-4o keeps 2 of 3);
  // stickiness binds to that step's clone, so the RR list becomes [sticky, ...6 kept].
  const baseline = await runCappedRoundRobin(`${name}-baseline`, 2);
  const kept = new Set(
    baseline.attempts.filter((a) => a.modelStr === RR_MODELS[0]).map((a) => a.connectionId)
  );
  const openaiIds = (
    (await providersDb.getProviderConnections({ provider: "openai" })) as Array<{ id: string }>
  ).map((c) => c.id);
  const stickyId = openaiIds.find((id) => !kept.has(id));
  assert.ok(stickyId, "3 openai accounts with cap=2 leave one outside the first step's kept set");

  const rawHash = deriveMessageHash([{ role: "user", content: RR_PROMPT }]) as string;
  const scoped = createHash("sha256")
    .update(name)
    .update("\0")
    .update(rawHash)
    .digest("hex")
    .slice(0, 16);
  recordStickyBinding(scoped, stickyId as string, name);
  __setStickinessHeadroomFetcherForTests(async () => undefined);
  __setStickinessConnectionFetcherForTests(async () => undefined);
  __setStickinessQuotaCheckerForTests(() => false);
  try {
    const run = await runCappedRoundRobin(name, 2);
    assertCleanRoundRobinFailover(run, RR_MODELS.length * 2 + 1);
    assert.equal(run.attempts[0].connectionId, stickyId, "sticky target is attempted first");
  } finally {
    clearAllStickyBindings();
    __setStickinessHeadroomFetcherForTests(null);
    __setStickinessConnectionFetcherForTests(null);
    __setStickinessQuotaCheckerForTests(null);
  }
});

// ── Fix 4: comboTimeoutMs self-abort classification + trace finalization ───

test("Fix 4: abort-reason helpers classify the combo global timeout", () => {
  const ac = new AbortController();
  assert.equal(isComboGlobalTimeoutAbort(ac.signal), false);
  assert.equal(abortForComboGlobalTimeout([ac]), true);
  assert.equal(isComboGlobalTimeoutAbort(ac.signal), true);
  assert.equal(resolveParentAbortReason(ac.signal).message, COMBO_GLOBAL_TIMEOUT_REASON);

  const hedge = new AbortController();
  hedge.abort();
  assert.equal(resolveParentAbortReason(hedge.signal).message, COMBO_HEDGE_CANCELLED_REASON);

  const client = new AbortController();
  assert.equal(isComboSelfAbort(true, client.signal), true);
  assert.equal(isComboSelfAbort(true, null), true);
  assert.equal(isComboSelfAbort(false, client.signal), false);
  client.abort();
  assert.equal(isComboSelfAbort(true, client.signal), false, "real client abort stays a 499");
});

for (const targetTimeoutMs of [0, 60_000]) {
  test(`Fix 4: comboTimeoutMs firing mid-flight → 504 COMBO_TIMEOUT, not 499 (targetTimeoutMs=${targetTimeoutMs})`, async () => {
    resetComboTraceStore();
    saveModelsDevCapabilities({
      openai: {
        "gpt-4o-mini": { limit_context: 128000, limit_input: 128000, limit_output: 4096 },
      },
    } as never);
    const log = createLog();
    const abortReasons: string[] = [];
    const calls: string[] = [];
    const invocationId = `combo-flash-lite-${targetTimeoutMs}`;

    const result = await handleComboChat({
      body: { model: "fl", messages: [{ role: "user", content: "hi" }] },
      combo: {
        name: `fl-timeout-${targetTimeoutMs}`,
        models: ["openai/gpt-4o-mini", "anthropic/claude-3-haiku"],
        config: { maxRetries: 0, targetTimeoutMs, comboTimeoutMs: 1000 },
      },
      // Stalls until its abort signal fires, then answers like the chat path does for
      // an aborted dispatch: 499.
      handleSingleModel: (
        _body: unknown,
        modelStr: string,
        target: { modelAbortSignal?: AbortSignal }
      ) => {
        calls.push(modelStr);
        return new Promise<Response>((resolve) => {
          const signal = target?.modelAbortSignal;
          signal?.addEventListener(
            "abort",
            () => {
              const reason = signal.reason as Error | string | undefined;
              abortReasons.push(typeof reason === "string" ? reason : String(reason?.message));
              resolve(new Response("Client disconnected", { status: 499 }));
            },
            { once: true }
          );
        });
      },
      isModelAvailable: async () => true,
      log,
      settings: null,
      allCombos: null,
      invocationId,
    } as never);

    assert.equal(result.status, 504, "a self-inflicted timeout must surface as 504");
    const json = await result.json();
    assert.equal(json.error.code, "COMBO_TIMEOUT");
    assert.equal(calls.length, 1, "the second target is never reached");
    assert.deepEqual(abortReasons, [COMBO_GLOBAL_TIMEOUT_REASON]);
    assert.ok(
      !log.entries.some((e) => /Client disconnected \(499\)/.test(e.msg)),
      "must not log a client disconnect for our own abort"
    );

    const trace = getComboTrace(invocationId);
    assert.ok(trace, "trace must exist");
    assert.deepEqual(trace?.terminal, { status: 504, errorClass: null });
    const notReached = trace?.decisions.find((d) => d.decision === "not_reached");
    assert.equal(notReached?.target, "anthropic/claude-3-haiku");
  });
}

test("Fix 4: a genuine client abort still returns 499", async () => {
  const client = new AbortController();
  const result = await handleComboChat({
    body: { model: "fl", messages: [{ role: "user", content: "hi" }] },
    combo: {
      name: "fl-client-abort",
      models: ["openai/gpt-4o-mini", "anthropic/claude-3-haiku"],
      config: { maxRetries: 0, targetTimeoutMs: 0, comboTimeoutMs: 5000 },
    },
    handleSingleModel: () => {
      setTimeout(() => client.abort(), 10);
      return new Promise<Response>((resolve) =>
        client.signal.addEventListener(
          "abort",
          () => resolve(new Response("Client disconnected", { status: 499 })),
          { once: true }
        )
      );
    },
    isModelAvailable: async () => true,
    log: createLog(),
    settings: null,
    allCombos: null,
    signal: client.signal,
  } as never);
  assert.equal(result.status, 499);
});
