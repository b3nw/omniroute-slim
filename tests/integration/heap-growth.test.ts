import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// DB setup required by createSSEStream (via trackPendingRequest / appendRequestLog)
const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-heap-growth-"));
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.DISABLE_SQLITE_AUTO_BACKUP ??= "true";
process.env.APP_LOG_TO_FILE ||= "false";
const core = await import("../../src/lib/db/core.ts");

const { createSSEStream } = await import("../../open-sse/utils/stream.ts");
const usageHistory = await import("../../src/lib/usage/usageHistory.ts");
const { createRequestLogger } = await import("../../open-sse/utils/requestLogger.ts");
const providersDb = await import("../../src/lib/db/providers.ts");
const tracker = await import("../../open-sse/services/geminiRateLimitTracker.ts");
const { createEmbeddingResponse } = await import("../../src/lib/embeddings/service.ts");
const { handleComboChat } = await import("../../open-sse/services/combo.ts");
const { getMemoryStoreDiagnostics } = await import("../../open-sse/utils/heapPressure.ts");
const artifactWriter = await import("../../src/lib/usage/callLogArtifactWriter.ts");

const originalFetch = globalThis.fetch;

test.after(async () => {
  globalThis.fetch = originalFetch;
  tracker.setGeminiFreeTierEnforcementMode(null);
  usageHistory.clearPendingRequests();
  await artifactWriter.closeCallLogArtifactWriter(0);
  core.resetDbInstance();
  if (fs.existsSync(TEST_DATA_DIR)) {
    fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

const HAS_GC = typeof (globalThis as { gc?: () => void }).gc === "function";
const enc = new TextEncoder();

function sseChunks(n: number): Uint8Array[] {
  const parts: Uint8Array[] = [];
  for (let i = 0; i < n; i++) {
    parts.push(
      enc.encode(
        `data: {"id":"chatcmpl","object":"chat.completion.chunk","created":1,"model":"gpt-4o","choices":[{"delta":{"content":"x"},"index":0}]}\n\n`
      )
    );
  }
  parts.push(enc.encode(`data: [DONE]\n\n`));
  return parts;
}

async function runOneStream(i: number): Promise<void> {
  const ts = createSSEStream({
    mode: "passthrough",
    clientResponseFormat: "openai",
    connectionId: `heap-${i}`,
  }) as TransformStream<Uint8Array, Uint8Array>;
  const writer = ts.writable.getWriter();
  const reader = ts.readable.getReader();
  const chunks = sseChunks(10);
  const pump = (async () => {
    for (const c of chunks) await writer.write(c);
    await writer.close();
  })();
  for (;;) {
    const { done } = await reader.read();
    if (done) break;
  }
  await pump;
}

async function gcSettle(): Promise<void> {
  const gc = (globalThis as { gc?: () => void }).gc!;
  gc();
  await new Promise((r) => setTimeout(r, 50));
  gc();
}

test("SSE pipeline does not leak heap across 500 streams", { skip: !HAS_GC }, async () => {
  for (let i = 0; i < 50; i++) await runOneStream(i); // warmup
  await gcSettle();
  const baseline = process.memoryUsage().heapUsed;

  for (let i = 0; i < 500; i++) await runOneStream(i);
  await gcSettle();
  const after = process.memoryUsage().heapUsed;

  const growthMB = (after - baseline) / 1024 / 1024;
  console.log(`[heap] growth=${growthMB.toFixed(2)}MB after 500 streams`);
  // Ceiling is 20MB — goal is detecting linear growth (leaks), not noise.
  // If growth is stably near this boundary, raise to 30MB with justification.
  assert.ok(growthMB < 20, `heap grew ${growthMB.toFixed(1)}MB after 500 streams (ceiling 20MB)`);
});

// ── #51: mixed embeddings / streaming / combo workload ───────────────────────

const MiB = 1024 * 1024;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const quietLog = { debug() {}, info() {}, warn() {}, error() {} };
const jsonHeaders = { "content-type": "application/json" };

function geminiFetchMock(): typeof fetch {
  return (async (_input: RequestInfo | URL, init: RequestInit = {}) => {
    const headers = new Headers(init.headers as HeadersInit);
    const key = headers.get("x-goog-api-key") || headers.get("authorization") || "";
    if (key.includes("AIza-heap-1")) {
      // Upstream 429 on key 1 → sibling-key rotation; Retry-After keeps it cycling.
      return new Response(
        JSON.stringify({ error: { code: 429, message: "Resource has been exhausted" } }),
        { status: 429, headers: { ...jsonHeaders, "Retry-After": "1" } }
      );
    }
    return new Response(
      JSON.stringify({
        embedding: { values: [0.1, 0.2, 0.3] },
        usage: { prompt_tokens: 12, total_tokens: 12 },
      }),
      { status: 200, headers: jsonHeaders }
    );
  }) as typeof fetch;
}

async function runEmbeddingCycle(i: number): Promise<void> {
  const res = await createEmbeddingResponse({ model: "gemini/gemini-embedding-2", input: `h${i}` });
  await res.arrayBuffer();
  // Rotating synthetic keys drive the tracker's per-(connection, model) maps.
  tracker.reserveGeminiPreDispatchLimit("gemini-embedding-2", { connectionId: `heap-rot-${i}` });
  tracker.incrementTokenUsage("gemini-embedding-2", 12, `heap-rot-${i}`);
}

async function runStreamCycle(i: number): Promise<void> {
  const connectionId = `heap-stream-${i % 16}`;
  const pendingId = String(
    usageHistory.trackPendingRequest("gpt-4o", "openai", connectionId, true, {
      clientRequest: { messages: [{ role: "user", content: "x".repeat(4096) }] },
    })
  );
  const reqLogger = await createRequestLogger("openai", "openai", "gpt-4o", {
    enabled: false,
    requestId: pendingId,
    connectionId,
    model: "gpt-4o",
    provider: "openai",
  });
  const ts = createSSEStream({
    mode: "passthrough",
    clientResponseFormat: "openai",
    connectionId,
    model: "gpt-4o",
    provider: "openai",
    pendingRequestId: pendingId,
    reqLogger,
    onComplete: () => {
      usageHistory.finalizePendingRequestById(pendingId, { status: 200 });
    },
  } as Parameters<typeof createSSEStream>[0]) as TransformStream<Uint8Array, Uint8Array>;
  const writer = ts.writable.getWriter();
  const reader = ts.readable.getReader();
  const earlyAbort = i % 10 === 0;
  const pump = (async () => {
    for (const chunk of sseChunks(10)) {
      reqLogger.appendProviderChunk(new TextDecoder().decode(chunk));
      await writer.write(chunk);
    }
    await writer.close();
  })().catch(() => {});
  if (earlyAbort) {
    await reader.read();
    await reader.cancel("client disconnected").catch(() => {});
    await writer.abort("client disconnected").catch(() => {});
  } else {
    for (;;) {
      const { done } = await reader.read();
      if (done) break;
    }
  }
  await pump;
  usageHistory.finalizePendingRequestById(pendingId, { status: earlyAbort ? 499 : 200 });
}

const lateBodies = { created: 0, cancelled: 0 };

// A late upstream SSE body, socket-like: a ref'd timer would end it, so even an unexpected
// reader finishes instead of parking on a handle-less `pull() {}` body that never settles.
function lateSseResponse(): Response {
  let timer: ReturnType<typeof setTimeout> | undefined;
  lateBodies.created++;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      timer = setTimeout(() => {
        controller.enqueue(enc.encode("data: [DONE]\n\n"));
        controller.close();
      }, 1_000);
    },
    cancel() {
      clearTimeout(timer);
      lateBodies.cancelled++;
    },
  });
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

async function runComboCycle(i: number): Promise<void> {
  const res = await handleComboChat({
    body: { messages: [{ role: "user", content: "x".repeat(2048) }] },
    combo: {
      name: `heap-combo-${i % 4}`,
      strategy: "priority",
      models: ["heapfail/m", "heapslow/m", "heapok/m"],
      config: { maxRetries: 0, retryDelayMs: 1, fallbackDelayMs: 0, targetTimeoutMs: 5 },
    },
    handleSingleModel: async (_body: unknown, modelStr: string) => {
      if (modelStr.startsWith("heapfail/")) {
        return new Response(JSON.stringify({ error: { message: "boom" } }), {
          status: 500,
          headers: jsonHeaders,
        });
      }
      if (modelStr.startsWith("heapslow/")) {
        await sleep(10); // loses the 5 ms per-target timeout race
        return lateSseResponse();
      }
      return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), {
        status: 200,
        headers: jsonHeaders,
      });
    },
    isModelAvailable: async () => true,
    log: quietLog,
    settings: null,
    relayOptions: null,
    allCombos: null,
  } as unknown as Parameters<typeof handleComboChat>[0]);
  await res.arrayBuffer().catch(() => {});
}

const CYCLE_DEADLINE_MS = 15_000;

async function runMixedIteration(i: number): Promise<void> {
  const slot = i % 4;
  const kind = slot < 2 ? "embedding" : slot === 2 ? "stream" : "combo";
  const cycle =
    slot < 2 ? runEmbeddingCycle(i) : slot === 2 ? runStreamCycle(i) : runComboCycle(i);
  // Ref'd per-cycle deadline. Production always has a live listening socket; this test does
  // not, so a wait woken only by an unref'd handle (e.g. combo's loop-safety timer) would
  // otherwise drain the event loop into node:test's anonymous "Promise resolution is still
  // pending" cancellation. A stalled cycle fails here instead, naming itself.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const active = process.getActiveResourcesInfo().join(",");
      reject(new Error(`${kind} cycle ${i} stalled > ${CYCLE_DEADLINE_MS}ms (active: ${active})`));
    }, CYCLE_DEADLINE_MS);
  });
  try {
    await Promise.race([cycle, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

async function settledHeapUsed(): Promise<number> {
  for (let n = 0; n < 3; n++) await gcSettle();
  return process.memoryUsage().heapUsed;
}

test(
  "#51 mixed embeddings/streaming/combo workload: bounded retained heap and capped stores",
  { skip: !HAS_GC },
  async () => {
    await core.ensureDbInitialized();
    // Local free-tier caps would short-circuit the upstream path under this request rate.
    tracker.setGeminiFreeTierEnforcementMode("off");
    for (const n of [1, 2]) {
      await providersDb.createProviderConnection({
        provider: "gemini",
        authType: "apikey",
        name: `heap-${n}`,
        apiKey: `AIza-heap-${n}`,
        isActive: true,
        priority: n,
        providerSpecificData: {},
      });
    }
    globalThis.fetch = geminiFetchMock();

    for (let i = 0; i < 100; i++) await runMixedIteration(i); // warmup
    const baseline = await settledHeapUsed();

    const deltas: number[] = [];
    for (let i = 0; i < 2000; i++) {
      await runMixedIteration(100 + i);
      if ((i + 1) % 500 === 0) deltas.push((await settledHeapUsed()) - baseline);
    }
    const mb = deltas.map((d) => (d / MiB).toFixed(2));
    const slope = (deltas[3] - deltas[1]) / MiB;
    console.log(`[heap#51] retained delta MiB @500/1000/1500/2000=${mb.join("/")}`);
    console.log(`[heap#51] slope 1000->2000=${slope.toFixed(2)}MiB`);
    for (const [idx, delta] of deltas.entries()) {
      assert.ok(delta < 25 * MiB, `checkpoint ${(idx + 1) * 500}: retained ${mb[idx]}MiB ≥ 25`);
    }
    assert.ok(slope < 5, `retained heap kept growing ${slope.toFixed(2)}MiB from 1000 → 2000`);
    // #51 Group 3: every late body that lost the per-target timeout race was cancelled.
    assert.ok(lateBodies.created > 0, "the slow combo target was dispatched");
    assert.equal(lateBodies.cancelled, lateBodies.created, "a losing race body was left open");

    const stores = getMemoryStoreDiagnostics();
    console.log(`[heap#51] stores=${JSON.stringify(stores)}`);
    for (const [name, snap] of Object.entries(stores)) {
      if (typeof snap.cap === "number") {
        assert.ok(snap.entries <= snap.cap, `${name}: ${snap.entries} entries > cap ${snap.cap}`);
      }
    }
  }
);
