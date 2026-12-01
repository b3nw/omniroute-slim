// tests/unit/memory-leak-issue-51.test.ts
// #51: un-evictable V8 heap retention (3.3 GB after ~30h in prod). Pins every audited
// retainer: the pending/completed request-detail stores, the combo 10-minute safety
// timer, losing race Response bodies, the rotating-key gemini-cli quota cache, the Gemini
// rate-limit tracker, the CCR evictor, the sessionManager orphan, and the store
// diagnostics (which must never reach the unauthenticated health views).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-issue-51-"));
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.DISABLE_SQLITE_AUTO_BACKUP ??= "true";
process.env.APP_LOG_TO_FILE ||= "false";

const core = await import("../../src/lib/db/core.ts");
const heap = await import("../../open-sse/utils/heapPressure.ts");
const usageHistory = await import("../../src/lib/usage/usageHistory.ts");
const completed = await import("../../src/lib/usage/completedRequestDetails.ts");
const { CALL_LOGS_DIR } = await import("../../src/lib/usage/callLogArtifacts.ts");
const artifactWriter = await import("../../src/lib/usage/callLogArtifactWriter.ts");
const tracker = await import("../../open-sse/services/geminiRateLimitTracker.ts");
const geminiCli = await import("../../open-sse/services/usage/gemini-cli.ts");
const ccr = await import("../../open-sse/services/compression/engines/ccr/index.ts");
const sessions = await import("../../open-sse/services/sessionManager.ts");
const { buildTargetTimeoutRunner } =
  await import("../../open-sse/services/combo/targetTimeoutRunner.ts");
const { COMBO_LOOP_SAFETY_TIMEOUT_MS } =
  await import("../../open-sse/services/combo/comboPredicates.ts");
const { handleComboChat } = await import("../../open-sse/services/combo.ts");
const { handleChatCore } = await import("../../open-sse/handlers/chatCore.ts");
const { createPool, upsertAllocations } = await import("../../src/lib/db/quotaPools.ts");
const { setModelCap } = await import("../../src/lib/db/quotaModelCaps.ts");
const { recordConsumption } = await import("../../src/lib/quota/enforce.ts");
const healthRoute = await import("../../src/app/api/monitoring/health/route.ts");
const healthzRoute = await import("../../src/app/healthz/route.ts");
const { makeManagementSessionRequest } = await import("../helpers/managementSession.ts");

type StoreSnapshot = { entries: number; bytes?: number; cap?: number };
type Detail =
  ReturnType<typeof usageHistory.getPendingById> extends Map<string, infer D> ? D : never;

// Namespace access so this file still loads (and fails behaviourally) before the fix.
const storeDiagnostics = (): Record<string, StoreSnapshot> =>
  (
    heap as unknown as { getMemoryStoreDiagnostics?: () => Record<string, StoreSnapshot> }
  ).getMemoryStoreDiagnostics?.() ?? {};
const anchored = <T>(name: string): T | undefined =>
  (globalThis as Record<symbol, unknown>)[Symbol.for(name)] as T | undefined;

const noopLog = { debug() {}, info() {}, warn() {}, error() {} };
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const json = { "content-type": "application/json" };

test.before(async () => {
  await core.ensureDbInitialized();
});

test.after(async () => {
  usageHistory.clearPendingRequests();
  await artifactWriter.closeCallLogArtifactWriter(0);
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

// ── Group 1: pending + completed request-detail stores ──────────────────────

test("pendingById: insert enforces the 1000 cap synchronously; the pressure evictor sweeps stale details and drops streamChunks", () => {
  usageHistory.clearPendingRequests();
  const ids: string[] = [];
  for (let i = 0; i < 1200; i++) {
    ids.push(String(usageHistory.trackPendingRequest("m51", "p51", `conn-${i % 7}`, true)));
  }
  const pending = usageHistory.getPendingById();
  assert.ok(
    pending.size <= 1000,
    `pendingById must stay at its cap on insert, got ${pending.size}`
  );
  assert.ok(pending.has(ids[ids.length - 1]), "the newest detail survives");
  assert.equal(pending.has(ids[0]), false, "the oldest detail is evicted");

  usageHistory.clearPendingRequests();
  const staleId = String(usageHistory.trackPendingRequest("m51", "p51", "conn-stale", true));
  const freshId = String(usageHistory.trackPendingRequest("m51", "p51", "conn-fresh", true));
  (pending.get(staleId) as Detail).startedAt = Date.now() - 10 * 60_000;
  for (const id of [staleId, freshId]) {
    (pending.get(id) as Detail).streamChunks = { provider: ["x".repeat(384 * 1024)] };
  }
  heap.runMemoryPressureEvictors();
  assert.equal(pending.has(staleId), false, "details older than 5 min are evicted");
  assert.ok(pending.has(freshId), "in-flight details survive");
  assert.equal(pending.get(freshId)?.streamChunks ?? null, null, "streamChunks are released");
  usageHistory.clearPendingRequests();
});

test("an evicted request's explicit id never updates or finalizes a sibling's pending slot", async () => {
  const { finalizePendingScope, updatePendingScope } =
    await import("../../src/lib/usage/pendingRequestScope.ts");
  const pending = usageHistory.getPendingById();
  const evictions: Array<[string, (aId: string) => void]> = [
    [
      "insert cap",
      () => {
        // 2 + 999 = one over the 1000 cap → exactly the oldest (A) is evicted on insert.
        for (let i = 0; i < 999; i++) {
          usageHistory.trackPendingRequest("m51", "p51", `f-${i}`, true);
        }
      },
    ],
    [
      "pressure sweep",
      (aId) => {
        (pending.get(aId) as Detail).startedAt = Date.now() - 10 * 60_000;
        heap.runMemoryPressureEvictors();
      },
    ],
  ];
  for (const [label, evict] of evictions) {
    usageHistory.clearPendingRequests();
    completed.clearCompletedDetails();
    const aId = String(usageHistory.trackPendingRequest("m51", "p51", "conn-ab", true));
    const bId = String(usageHistory.trackPendingRequest("m51", "p51", "conn-ab", true));
    evict(aId);
    assert.equal(pending.has(aId), false, `${label}: A is evicted`);
    assert.ok(pending.has(bId), `${label}: B is still in flight`);

    const scopeA = { id: aId, model: "m51", provider: "p51", connectionId: "conn-ab" };
    updatePendingScope(scopeA, { stage: "a-late-stage", providerUrl: "https://a.example" });
    finalizePendingScope(scopeA, { status: 200, clientResponse: { from: "A" } });
    const b = pending.get(bId) as Detail;
    assert.ok(b, `${label}: A's late completion leaves B's slot pending`);
    assert.equal(b.clientResponse, undefined, `${label}: B did not receive A's response`);
    assert.notEqual(b.stage, "a-late-stage", `${label}: B did not receive A's update`);
    assert.equal(completed.getCompletedDetails().size, 0, `${label}: nothing was finalized`);
    assert.equal(usageHistory.getPendingRequests().byAccount["conn-ab"]?.["m51 (p51)"], 1);
  }
  usageHistory.clearPendingRequests();
});

test("completedDetails: rejected finalizations arm no cleanup timer", () => {
  usageHistory.clearPendingRequests();
  completed.clearCompletedDetails();
  // A function survives the preview truncation but not structuredClone → the store rejects it.
  const uncloneable = { status: 200, providerResponse: { fn() {} }, skipArtifactEnrichment: true };
  for (let i = 0; i < 300; i++) {
    const id = usageHistory.trackPendingRequest("m51", "p51", `rej-${i % 3}`, true);
    assert.equal(usageHistory.finalizePendingRequestById(id, uncloneable), true);
  }
  assert.equal(usageHistory.getPendingById().size, 0, "every pending slot is still released");
  assert.deepEqual(completed.getCompletedDetailsCacheStats(), {
    entries: 0,
    cleanupTimers: 0,
    bytes: 0,
  });
  completed.scheduleCompletedDetailCleanup("never-cached");
  assert.equal(completed.getCompletedDetailsCacheStats().cleanupTimers, 0);

  const okId = usageHistory.trackPendingRequest("m51", "p51", "rej-ok", true);
  usageHistory.finalizePendingRequestById(okId, { status: 200, skipArtifactEnrichment: true });
  assert.equal(completed.getCompletedDetailsCacheStats().cleanupTimers, 1, "cached → one timer");
  completed.clearCompletedDetails();
});

const MiB = 1024 * 1024;
const completedDetail = (id: string, extra: Partial<Detail> = {}): Detail => ({
  id,
  model: "m51",
  provider: "p51",
  connectionId: "c51",
  startedAt: Date.now(),
  ...extra,
});

test("completedDetails: anchored on globalThis, capped at 256, drained (timers + aliases + bytes) by the pressure evictor", () => {
  completed.clearCompletedDetails();
  for (let i = 0; i < 300; i++) {
    completed.storeCompletedDetail(completedDetail(`cd-${i}`));
    completed.scheduleCompletedDetailCleanup(`cd-${i}`);
    completed.linkCompletedDetailToCallLog(`log-${i}`, `cd-${i}`);
  }
  assert.equal(completed.getCompletedDetails().size, 256, "MAX_COMPLETED_DETAILS is 256");
  assert.equal(completed.getCompletedDetails().has("cd-0"), false, "the oldest detail is evicted");

  const state = anchored<{
    completedDetails: Map<string, unknown>;
    completedDetailTimers: Map<string, unknown>;
    completedDetailBytes: Map<string, number>;
    totalCompletedDetailBytes: number;
  }>("omniroute.usage.completedDetails");
  assert.ok(state?.completedDetails instanceof Map, "the detail maps live on globalThis");
  assert.equal(state.completedDetails, completed.getCompletedDetails());
  assert.equal(state.completedDetailBytes.size, 256, "byte accounting is anchored alongside");
  const snap = storeDiagnostics()["usage.completedDetails"];
  assert.equal(snap?.cap, 256);
  assert.equal(snap?.bytes, completed.getCompletedDetailsByteSize());
  assert.ok((snap?.bytes ?? 0) > 0, "the inspector reports the accounted bytes");

  heap.runMemoryPressureEvictors();
  assert.equal(completed.getCompletedDetails().size, 0);
  assert.equal(state.completedDetailTimers.size, 0, "pending cleanup timers are cleared");
  assert.equal(completed.getCompletedDetailsByteSize(), 0, "byte accounting is reset");
  assert.equal(state.completedDetailBytes.size, 0);
  assert.equal(completed.getEstablishedCallLogId("cd-299"), undefined);
});

test("completedDetails: the 16 MiB byte budget evicts the oldest entries and rejects an oversized one", () => {
  completed.clearCompletedDetails();
  assert.equal(completed.MAX_COMPLETED_DETAILS_BYTES, 16 * MiB);
  for (let i = 0; i < 4; i++) {
    const stored = completed.storeCompletedDetail(
      completedDetail(`big-${i}`, { clientRequest: String(i).repeat(5 * MiB) })
    );
    assert.equal(stored, true, `big-${i} fits the budget on its own`);
  }
  const details = completed.getCompletedDetails();
  assert.equal(details.has("big-0"), false, "the oldest entry pays for the budget overflow");
  assert.ok(details.has("big-3"), "the newest entry survives");
  const bytes = completed.getCompletedDetailsByteSize();
  assert.ok(bytes <= completed.MAX_COMPLETED_DETAILS_BYTES, `${bytes} bytes exceed the budget`);
  assert.deepEqual(completed.getCompletedDetailsCacheStats(), {
    entries: details.size,
    cleanupTimers: 0,
    bytes,
  });

  // A single entry above the whole budget is never cached, and drops its stale predecessor.
  const oversized = completedDetail("big-3", { clientRequest: "y".repeat(17 * MiB) });
  assert.equal(completed.storeCompletedDetail(oversized), false);
  assert.equal(details.has("big-3"), false);
  assert.ok(completed.getCompletedDetailsByteSize() < bytes, "its predecessor's bytes are freed");
  completed.clearCompletedDetails();
});

test("completedDetails: stream chunks keep 64 per stage plus a truncation marker, detached from the input", () => {
  completed.clearCompletedDetails();
  const provider = Array.from({ length: 100 }, (_, i) => `data: provider ${i}\n\n`);
  const openai = Array.from({ length: 10 }, (_, i) => `data: openai ${i}\n\n`);
  const input = completedDetail("chunks-51", { streamChunks: { provider, openai } });
  assert.equal(completed.storeCompletedDetail(input), true);

  const stored = completed.getCompletedDetails().get("chunks-51");
  assert.ok(stored?.streamChunks?.provider);
  assert.equal(stored.streamChunks.provider.length, 65);
  assert.deepEqual(stored.streamChunks.provider.slice(0, 64), provider.slice(0, 64));
  assert.equal(stored.streamChunks.provider[64], "[TRUNCATED_STREAM_CHUNKS: 36]");
  assert.deepEqual(stored.streamChunks.openai, openai, "a stage under the cap is untouched");
  assert.equal(input.streamChunks?.provider?.length, 100, "the caller's detail is not mutated");
  assert.notEqual(stored, input, "the cache keeps a detached copy");
  completed.clearCompletedDetails();
});

test("maybeEnrichCompletedDetail does not re-hydrate a 512 KiB artifact blob into RAM", async () => {
  assert.ok(CALL_LOGS_DIR, "call log artifacts need a data dir");
  const connectionId = "conn-enrich-51";
  const model = "m-enrich-51";
  const relPath = path.posix.join("2026-11-28", "issue-51-enrich.json");
  const blob = "y".repeat(500 * 1024);
  fs.mkdirSync(path.join(CALL_LOGS_DIR, "2026-11-28"), { recursive: true });
  fs.writeFileSync(
    path.join(CALL_LOGS_DIR, relPath),
    JSON.stringify({
      schemaVersion: 5,
      summary: { id: "issue-51-enrich" },
      requestBody: null,
      responseBody: blob,
      error: null,
      pipeline: { providerResponse: blob, clientResponse: blob },
    })
  );
  core
    .getDbInstance()
    .prepare(
      "INSERT INTO call_logs (id, timestamp, connection_id, model, artifact_relpath) VALUES (?, ?, ?, ?, ?)"
    )
    .run("issue-51-enrich", new Date().toISOString(), connectionId, model, relPath);

  usageHistory.clearPendingRequests();
  const id = String(usageHistory.trackPendingRequest(model, "p51", connectionId, true));
  assert.ok(usageHistory.finalizePendingRequestById(id, { status: 200 }));
  // The cache stores a detached copy, so enrichment replaces the entry — re-read it.
  const cached = () => completed.getCompletedDetails().get(id);
  assert.ok(cached(), "finalized detail is cached");
  for (let i = 0; i < 200 && !cached()?.providerResponse; i++) await sleep(10);
  const detail = cached();
  assert.ok(detail?.providerResponse, "enrichment back-filled the response from the artifact");
  const retained =
    JSON.stringify(detail?.providerResponse ?? "").length +
    JSON.stringify(detail?.clientResponse ?? "").length;
  assert.ok(retained < 64 * 1024, `enriched detail retains ${retained} chars (512 KiB blob)`);
  completed.clearCompletedDetails();
});

function sseResponse(): Response {
  const chunk = (delta: Record<string, unknown>, finish: string | null = null) =>
    `data: ${JSON.stringify({ id: "c51", object: "chat.completion.chunk", created: 1, model: "gpt-4o-mini", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
  return new Response(
    chunk({ role: "assistant", content: "hi" }) + chunk({}, "stop") + "data: [DONE]\n\n",
    { status: 200, headers: { "Content-Type": "text/event-stream" } }
  );
}

function chatArgs(connectionId: string, extra: Record<string, unknown> = {}) {
  const body = { model: "gpt-4o-mini", stream: true, messages: [{ role: "user", content: "hi" }] };
  return {
    body: structuredClone(body),
    modelInfo: { provider: "openai", model: "gpt-4o-mini", extendedContext: false },
    credentials: { apiKey: "sk-issue-51", connectionId, providerSpecificData: {} },
    log: noopLog,
    clientRawRequest: {
      endpoint: "/v1/chat/completions",
      body: structuredClone(body),
      headers: new Headers({ accept: "text/event-stream" }),
    },
    connectionId,
    ...extra,
  } as unknown as Parameters<typeof handleChatCore>[0];
}

const pendingIdsFor = (connectionId: string) =>
  [...usageHistory.getPendingById().values()]
    .filter((detail) => detail.connectionId === connectionId)
    .map((detail) => detail.id);

test("handleChatCore releases its pendingById slot when an unexpected throw escapes", async () => {
  usageHistory.clearPendingRequests();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => sseResponse();
  try {
    await assert.rejects(
      handleChatCore(
        chatArgs("conn-throw-51", {
          onRequestSuccess: async () => {
            throw new Error("issue-51 unexpected throw");
          },
        })
      ),
      /issue-51 unexpected throw/
    );
    assert.deepEqual(pendingIdsFor("conn-throw-51"), [], "the slot must not be orphaned");
  } finally {
    globalThis.fetch = originalFetch;
    usageHistory.clearPendingRequests();
  }
});

test("quota-share 429 releases the handler's own pending slot by id, not the oldest FIFO slot", async () => {
  usageHistory.clearPendingRequests();
  const connectionId = "conn-quota-51";
  const apiKeyId = "key-quota-51";
  const pool = createPool({ connectionId, name: "issue-51 pool" });
  upsertAllocations(pool.id, [{ apiKeyId, weight: 100, policy: "hard" }]);
  setModelCap({
    poolId: pool.id,
    apiKeyId,
    model: "gpt-4o-mini",
    capValue: 1,
    capUnit: "requests",
  });
  await recordConsumption({
    apiKeyId,
    connectionId,
    provider: "openai",
    model: "gpt-4o-mini",
    cost: { requests: 1 },
  });
  // An unrelated, older in-flight request on the same (model, provider, connection).
  const olderId = String(
    usageHistory.trackPendingRequest("gpt-4o-mini", "openai", connectionId, true)
  );

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => sseResponse();
  try {
    const result = (await handleChatCore(
      chatArgs(connectionId, { apiKeyInfo: { id: apiKeyId, name: "issue-51" } })
    )) as unknown as { status: number };
    assert.equal(result.status, 429, "the per-key model cap blocks the request");
    assert.deepEqual(pendingIdsFor(connectionId), [olderId], "only the unrelated slot remains");
  } finally {
    globalThis.fetch = originalFetch;
    usageHistory.clearPendingRequests();
  }
});

// ── Groups 2 + 3: combo safety timer and losing race bodies ─────────────────

test("combo: 200 failing priority combos leave no 10-minute loop-safety timer behind", async () => {
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const live = new Set<unknown>();
  globalThis.setTimeout = ((fn: (...a: unknown[]) => void, ms?: number, ...rest: unknown[]) => {
    const handle = realSetTimeout(fn, ms, ...rest);
    if (ms === COMBO_LOOP_SAFETY_TIMEOUT_MS) live.add(handle);
    return handle;
  }) as unknown as typeof setTimeout;
  globalThis.clearTimeout = ((handle?: Parameters<typeof clearTimeout>[0]) => {
    live.delete(handle);
    realClearTimeout(handle);
  }) as typeof clearTimeout;
  try {
    for (let n = 0; n < 200; n++) {
      const res = await handleComboChat({
        body: {},
        combo: {
          name: `issue-51-failing-${n}`,
          strategy: "priority",
          models: [`p51a${n}/m`, `p51b${n}/m`],
          config: { maxRetries: 0, retryDelayMs: 1, fallbackDelayMs: 0 },
        },
        handleSingleModel: async () =>
          new Response(JSON.stringify({ error: { message: "boom" } }), {
            status: 500,
            headers: json,
          }),
        isModelAvailable: async () => true,
        log: noopLog,
        settings: null,
        relayOptions: null,
        allCombos: null,
      } as unknown as Parameters<typeof handleComboChat>[0]);
      assert.ok(res.status >= 400, `combo ${n} fails over to an error, got ${res.status}`);
    }
    assert.equal(live.size, 0, `${live.size} loop-safety timers still pin combo closures`);
  } finally {
    globalThis.setTimeout = realSetTimeout;
    globalThis.clearTimeout = realClearTimeout;
  }
});

function trackedStreamResponse(contentType = "application/json") {
  const state = { cancelled: false };
  const body = new ReadableStream<Uint8Array>({
    pull() {},
    cancel() {
      state.cancelled = true;
    },
  });
  return {
    response: new Response(body, { status: 200, headers: { "content-type": contentType } }),
    state,
  };
}

test("targetTimeoutRunner cancels the late Response body when the timeout already won", async () => {
  const late = trackedStreamResponse("text/event-stream");
  const runner = buildTargetTimeoutRunner({
    comboTargetTimeoutMs: 20,
    comboNonStreamingTargetTimeoutMs: 0,
    log: noopLog,
    handleSingleModel: async () => {
      await sleep(30); // resolves ~10 ms after the timeout fired
      return late.response;
    },
  } as unknown as Parameters<typeof buildTargetTimeoutRunner>[0]);
  const res = await runner({ stream: true }, "issue-51/slow-model");
  assert.equal(res.status, 504);
  await sleep(60);
  assert.equal(late.state.cancelled, true, "the losing upstream stream must be cancelled");
});

test("combo hedging cancels the losing leg's Response body once another leg succeeded", async () => {
  const loser = trackedStreamResponse();
  const res = await handleComboChat({
    body: { stream: true },
    combo: {
      name: "issue-51-hedged",
      strategy: "priority",
      models: ["p51-hedge-a/m", "p51-hedge-b/m"],
      config: {
        maxRetries: 0,
        retryDelayMs: 1,
        zeroLatencyOptimizationsEnabled: true,
        hedging: true,
        hedgeDelayMs: 5,
      },
    },
    handleSingleModel: async (_body: unknown, modelStr: string) => {
      if (modelStr.startsWith("p51-hedge-a/")) {
        await sleep(60); // ignores the hedge abort and resolves after the winner
        return loser.response;
      }
      return new Response(JSON.stringify({ choices: [{ message: { content: "fast" } }] }), {
        status: 200,
        headers: json,
      });
    },
    isModelAvailable: async () => true,
    log: noopLog,
    settings: null,
    relayOptions: null,
    allCombos: null,
  } as unknown as Parameters<typeof handleComboChat>[0]);
  assert.equal(res.status, 200);
  assert.match(await res.text(), /fast/);
  await sleep(150);
  assert.equal(loser.state.cancelled, true, "the hedged loser's upstream body must be cancelled");
});

// ── Groups 4 + 5: rotating-key quota caches ─────────────────────────────────

test("gemini-cli quota cache: 500 rotating token prefixes stay capped and the evictor drains it", async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return new Response(
      JSON.stringify({ buckets: [{ modelId: "gemini-2.5-pro", remainingFraction: 0.5 }] }),
      { status: 200, headers: json }
    );
  };
  // The cache keys on accessToken.slice(0, 16), which rotates hourly in production.
  const token = (i: number) => `ya29.rot${String(i).padStart(8, "0")}-rest-of-token`;
  const fetchUsage = (i: number) =>
    geminiCli.fetchGeminiCliUsage({ accessToken: token(i), projectId: "proj-51", tier: "pro" });
  try {
    for (let i = 0; i < 500; i++) await fetchUsage(i);
    assert.equal(calls, 500);
    await fetchUsage(0);
    assert.equal(calls, 501, "the oldest rotated-out prefix is no longer retained");
    await fetchUsage(499);
    assert.equal(calls, 501, "a recent prefix is still served from cache");
    const snap = storeDiagnostics()["usage.geminiCliQuota"];
    assert.ok(snap, "usage.geminiCliQuota inspector is wired");
    assert.ok(snap.entries <= 256, `gemini-cli quota cache holds ${snap.entries} entries`);

    heap.runMemoryPressureEvictors();
    assert.equal(storeDiagnostics()["usage.geminiCliQuota"]?.entries, 0);
    await fetchUsage(499);
    assert.equal(calls, 502, "the evictor drained the cache");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("geminiRateLimitTracker: 1000 rotating keys stay capped at 512; the evictor prunes stale windows", () => {
  tracker.resetCounters();
  const now = Date.now();
  for (let i = 0; i < 1000; i++) {
    tracker.incrementTokenUsage("gemini-embedding-2", 10, `rot-live-${i}`, now);
  }
  const state = anchored<{
    dailyTokenCounts: Map<string, unknown>;
    tokenWindows: Map<string, unknown>;
  }>("omniroute.geminiRateLimitTracker");
  assert.ok(state?.tokenWindows instanceof Map, "tracker maps live on globalThis");
  assert.ok(state.tokenWindows.size <= 512, `tracker holds ${state.tokenWindows.size} windows`);
  assert.ok(state.dailyTokenCounts.size <= 512);
  assert.equal(tracker.getMinuteTokenCount("gemini-embedding-2", "rot-live-999", now), 10);

  tracker.resetCounters();
  const twoDaysAgo = now - 2 * 86_400_000;
  for (let i = 0; i < 300; i++) {
    tracker.incrementRequestCount("gemini-embedding-2", `rot-stale-${i}`, twoDaysAgo);
    tracker.incrementRequestCount(`gemini/unknown-model-${i}`, `rot-stale-${i}`, twoDaysAgo);
  }
  heap.runMemoryPressureEvictors();
  assert.equal(storeDiagnostics()["quota.geminiRateLimitTracker"]?.entries, 0);
  tracker.resetCounters();
});

test("geminiRateLimitTracker: a default-connection RPD exhaustion survives cap and pressure eviction", async () => {
  const store = await import("../../src/lib/quota/geminiRateLimitStore.ts");
  const model = "gemini-embedding-2";
  const rpd = tracker.getModelRpd(model);
  assert.ok(rpd > 0, `${model} needs a static RPD limit`);
  // Non-default keys are SQLite-restorable; the default (no connectionId) key never is.
  tracker.setGeminiCounterPersistenceAdapter({ loadCounters: () => null, persistDelta() {} });
  try {
    tracker.resetInMemoryCountersOnly();
    for (let i = 0; i < rpd; i++) tracker.incrementDailyRequestCount(model, null);
    assert.equal(tracker.isRpdExhausted(model, null), true);

    for (let i = 0; i < 600; i++) tracker.incrementDailyRequestCount(model, `rpd-rot-${i}`);
    assert.ok((storeDiagnostics()["quota.geminiRateLimitTracker"]?.entries ?? 0) <= 512);
    heap.runMemoryPressureEvictors();
    assert.equal(tracker.getDailyRequestCount(model, null), rpd, "the live counter was kept");
    assert.equal(tracker.isRpdExhausted(model, null), true);
    const reservation = tracker.reserveGeminiPreDispatchLimit(model, { connectionId: null });
    assert.equal(reservation.allowed, false, "no reservation is admitted before the reset");
  } finally {
    tracker.resetCounters();
    store.registerGeminiRateLimitPersistence();
  }
});

// ── Groups 6 + 8: CCR evictor and sessionManager orphan ─────────────────────

test("compression.ccr evictor drops every durably-backed block plus retrieval counts", async () => {
  ccr.resetCcrStore();
  await ccr.flushCcrDurableWrites();
  const principal = "principal-51";
  // A 600 KiB block is over the 512 KiB persistence ceiling: the map holds its only copy.
  const soleText = `issue-51 sole ${"s".repeat(600 * 1024)}`;
  const soleHash = ccr.storeBlock(soleText, principal);
  await ccr.flushCcrDurableWrites();
  heap.runMemoryPressureEvictors();
  assert.equal(ccr.getCcrStoreStats(principal).entries, 1, "the unpersisted sole block stays");
  assert.equal(ccr.retrieveBlock(soleHash, principal), soleText, "its hash still resolves");

  const hashes: string[] = [];
  for (let i = 0; i < 20; i++) {
    hashes.push(ccr.storeBlock(`issue-51 block ${i} ${"z".repeat(2048)}`, principal));
  }
  ccr.recordRetrieval(hashes[0], principal);
  assert.equal(ccr.getCcrStoreStats(principal).entries, 21);
  assert.equal(ccr.effectiveMinChars(100, hashes[0], principal, 2), 200);
  heap.runMemoryPressureEvictors();
  assert.equal(ccr.getCcrStoreStats(principal).entries, 21, "queued persists are not durable yet");

  await ccr.flushCcrDurableWrites();
  heap.runMemoryPressureEvictors();
  assert.equal(ccr.getCcrStoreStats(principal).entries, 1, "only the memory-only block survives");
  assert.equal(ccr.effectiveMinChars(100, hashes[0], principal, 2), 100, "retrievals cleared");
  assert.equal(ccr.retrieveBlock(soleHash, principal), soleText);
  assert.match(String(ccr.retrieveBlock(hashes[5], principal)), /^issue-51 block 5 /);
  ccr.resetCcrStore();
  await ccr.flushCcrDurableWrites();
});

test("sessionManager: getSessionInfo expiry also drops the session from activeSessionsByKey", () => {
  sessions.clearSessions();
  sessions.touchSession("sess-51");
  sessions.registerKeySession("key-51", "sess-51");
  const realNow = Date.now;
  Date.now = () => realNow() + 16 * 60_000;
  try {
    assert.equal(sessions.getSessionInfo("sess-51"), null);
  } finally {
    Date.now = realNow;
  }
  assert.deepEqual(sessions.getAllActiveSessionCountsByKey(), {});
  sessions.clearSessions();
});

// ── Group 7: diagnostics, behind the management auth boundary ───────────────

test("heapDiagnostics appears only in the authenticated management health view", async () => {
  const anon = await healthRoute.GET(
    new Request("http://localhost/api/monitoring/health") as never
  );
  const anonBody = (await anon.json()) as Record<string, unknown>;
  assert.equal("heapDiagnostics" in anonBody, false, "GHSA-mvf8: no diagnostics for anonymous");
  const healthzText = await healthzRoute.GET().text();
  assert.doesNotMatch(healthzText, /heapDiagnostics|v8HeapStats|used_heap_size/);

  const req = await makeManagementSessionRequest("http://localhost/api/monitoring/health");
  const res = await healthRoute.GET(req as never);
  const body = (await res.json()) as {
    heapDiagnostics?: {
      v8HeapStats: { used_heap_size: number };
      heapSpaces: unknown[];
      stores: Record<string, StoreSnapshot>;
      registeredEvictors: string[];
    };
  };
  const diag = body.heapDiagnostics;
  assert.ok(diag, "the management view carries heapDiagnostics");
  assert.ok(diag.v8HeapStats.used_heap_size > 0);
  assert.ok(Array.isArray(diag.heapSpaces) && diag.heapSpaces.length > 0);
  for (const name of [
    "usage.pendingById",
    "usage.completedDetails",
    "compression.ccr",
    "quota.geminiRateLimitTracker",
    "usage.geminiCliQuota",
    "sessionManager",
    "db.readCache",
    "rateLimitManager.limiters",
    "callLogArtifactWriter.queuedBytes",
  ]) {
    assert.ok(name in diag.stores, `store inspector ${name} is wired`);
  }
  for (const name of ["usage.completedRequestDetails", "usage.pendingDetails"]) {
    assert.ok(diag.registeredEvictors.includes(name), `evictor ${name} is registered`);
  }
});
