// @ts-nocheck
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-combo-timeout-504-"));
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.DISABLE_SQLITE_AUTO_BACKUP ??= "true";
// Keep the post-headers streaming disconnect grace window short (default 10s).
process.env.STREAM_DISCONNECT_GRACE_PERIOD_MS ??= "300";
const core = await import("../../src/lib/db/core.ts");
const settingsDb = await import("../../src/lib/db/settings.ts");
const { clearIdempotency } = await import("../../src/lib/idempotencyLayer.ts");
const { getPendingRequests, clearPendingRequests, getCompletedDetails } =
  await import("../../src/lib/usage/usageHistory.ts");
const { clearInflight } = await import("../../open-sse/services/requestDedup.ts");
const { resetAll: resetAccountSemaphores } =
  await import("../../open-sse/services/accountSemaphore.ts");
const { getCallLogs, getCallLogById, waitForCallLogSaves } =
  await import("../../src/lib/usage/callLogs.ts");
const { handleChatCore, clearUpstreamProxyConfigCache } =
  await import("../../open-sse/handlers/chatCore.ts");
const {
  COMBO_PER_MODEL_TIMEOUT_REASON,
  COMBO_GLOBAL_TIMEOUT_REASON,
  COMBO_HEDGE_CANCELLED_REASON,
  classifyComboTimeoutAbort,
  isComboTimeoutAbort,
  isComboPerModelTimeoutReason,
  isComboGlobalTimeoutReason,
} = await import("../../open-sse/services/combo/comboAbortReasons.ts");
const { isRequestScopedUpstreamFailure } =
  await import("../../open-sse/services/combo/comboPredicates.ts");
const { STREAM_DISCONNECT_GRACE_PERIOD_MS } = await import("../../open-sse/config/constants.ts");

const originalFetch = globalThis.fetch;
const MODEL = "gpt-4o-mini";
const MODEL_KEY = `${MODEL} (openai)`;
// Production (src/sse/handlers/chatHelpers.ts) passes credentials.connectionId as the
// session-level connectionId too, so pending details and counters share this key.
const CONN_ID = "combo-timeout-504-conn";

function noopLog() {
  return { debug() {}, info() {}, warn() {}, error() {} };
}

async function flushAsyncSideEffects() {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
}

async function waitFor(fn, timeoutMs = 30000) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    const result = await fn();
    if (result) return result;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return null;
}

async function getLatestCallLog() {
  await waitForCallLogSaves(5000);
  const rows = await getCallLogs({ limit: 5 });
  if (!Array.isArray(rows) || rows.length === 0) return null;
  return getCallLogById(rows[0].id);
}

function latestCompletedDetail() {
  const details = [...getCompletedDetails().values()].filter(
    (detail) => detail.connectionId === CONN_ID
  );
  return details.at(-1) ?? null;
}

function assertNoPendingLeft() {
  const pending = getPendingRequests();
  assert.equal(pending.byModel[MODEL_KEY] ?? 0, 0);
  assert.equal(pending.byAccount[CONN_ID]?.[MODEL_KEY] ?? 0, 0);
  assert.equal(pending.details[CONN_ID], undefined);
}

function abortErrorFor(signal) {
  return signal?.reason instanceof DOMException && signal.reason.name === "AbortError"
    ? signal.reason
    : new DOMException("The operation was aborted", "AbortError");
}

/** fetch that never answers on its own and rejects with a generic AbortError on abort. */
function hangingFetch(onCalled) {
  return async (_url, init = {}) => {
    onCalled();
    return new Promise((_resolve, reject) => {
      const signal = init.signal;
      if (signal?.aborted) return reject(abortErrorFor(signal));
      signal?.addEventListener("abort", () => reject(abortErrorFor(signal)), { once: true });
    });
  };
}

function invoke({ stream, signal, content = "combo timeout logging", onStreamFailure }) {
  const body = {
    model: MODEL,
    stream,
    messages: [{ role: "user", content }],
  };
  return handleChatCore({
    body: structuredClone(body),
    modelInfo: { provider: "openai", model: MODEL, extendedContext: false },
    credentials: { apiKey: "sk-test", connectionId: CONN_ID, providerSpecificData: {} },
    log: noopLog(),
    clientRawRequest: {
      endpoint: "/v1/chat/completions",
      body: structuredClone(body),
      headers: new Headers({ accept: stream ? "text/event-stream" : "application/json" }),
      signal,
    },
    connectionId: CONN_ID,
    userAgent: "unit-test",
    onStreamFailure,
  });
}

/** Abort the client signal (with `reason`) once the upstream fetch is in flight. */
async function runPreHeadersAbort({ stream, reason }) {
  const controller = new AbortController();
  let fetchCalled;
  const called = new Promise((resolve) => (fetchCalled = resolve));
  globalThis.fetch = hangingFetch(() => fetchCalled());
  const invocation = invoke({ stream, signal: controller.signal });
  await called;
  controller.abort(reason);
  const result = await invocation;
  await flushAsyncSideEffects();
  return result;
}

function assertAborted499Result(result) {
  assert.equal(result.success, false);
  assert.equal(result.status, 499);
  assert.equal(result.error, "Request aborted");
}

async function assertCallLog(status, error) {
  const detail = await waitFor(async () => {
    const log = await getLatestCallLog();
    return log?.status === status ? log : null;
  }, 5000);
  const latest = detail ?? (await getLatestCallLog());
  assert.ok(latest, "expected a call log row");
  assert.equal(latest.status, status);
  assert.equal(latest.error, error);
  return latest;
}

function assertNoClientResponseLogged(log) {
  assert.equal(log.responseBody, null);
  // pipelinePayloads can be absent entirely when Node v22's callLogArtifactWorker fails
  // open, so only check clientResponse when the artifact was actually written.
  if (log.pipelinePayloads) assert.equal(log.pipelinePayloads.clientResponse, undefined);
}

/** fetch whose calls stay pending until the test resolves/rejects them; aborts reject. */
function controlledFetch() {
  const calls = [];
  globalThis.fetch = (_url, init = {}) =>
    new Promise((resolve, reject) => {
      const signal = init.signal;
      if (signal?.aborted) return reject(abortErrorFor(signal));
      signal?.addEventListener("abort", () => reject(abortErrorFor(signal)), { once: true });
      calls.push({ resolve, reject, signal });
    });
  const nthCall = async (n) => {
    assert.ok(await waitFor(() => calls.length >= n, 5000), `expected fetch call #${n}`);
    return calls[n - 1];
  };
  return { nthCall };
}

function chatCompletionResponse() {
  return new Response(
    JSON.stringify({
      id: "chatcmpl-a",
      object: "chat.completion",
      created: 1,
      model: MODEL,
      choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }),
    { status: 200, headers: { "content-type": "application/json" } }
  );
}

function assertOnlyOneRequestPending() {
  const pending = getPendingRequests();
  assert.equal(pending.byModel[MODEL_KEY], 1);
  assert.equal(pending.byAccount[CONN_ID]?.[MODEL_KEY], 1);
  assert.equal(pending.details[CONN_ID]?.[MODEL_KEY]?.length, 1);
}

test.beforeEach(async () => {
  await settingsDb.updateSettings({ call_log_pipeline_enabled: true });
});

test.afterEach(async () => {
  globalThis.fetch = originalFetch;
  clearPendingRequests();
  resetAccountSemaphores();
  getCompletedDetails().clear();
  await flushAsyncSideEffects();
  clearUpstreamProxyConfigCache();
  clearIdempotency();
  clearInflight();
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  fs.mkdirSync(TEST_DATA_DIR, { recursive: true });
});

test.after(() => {
  globalThis.fetch = originalFetch;
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

// ── classification helpers ────────────────────────────────────────────────

test("classifyComboTimeoutAbort maps per-model and global timeout reasons to 504", () => {
  const target = {
    status: 504,
    message: "Combo target timeout",
    errorCode: "combo_target_timeout",
  };
  const global = {
    status: 504,
    message: "Combo global timeout",
    errorCode: "combo_global_timeout",
  };
  assert.deepEqual(classifyComboTimeoutAbort(COMBO_PER_MODEL_TIMEOUT_REASON), target);
  assert.deepEqual(classifyComboTimeoutAbort(new Error(COMBO_PER_MODEL_TIMEOUT_REASON)), target);
  assert.deepEqual(classifyComboTimeoutAbort(COMBO_GLOBAL_TIMEOUT_REASON), global);
  assert.deepEqual(classifyComboTimeoutAbort(new Error(COMBO_GLOBAL_TIMEOUT_REASON)), global);
  assert.equal(isComboPerModelTimeoutReason(new Error(COMBO_PER_MODEL_TIMEOUT_REASON)), true);
  assert.equal(isComboGlobalTimeoutReason(COMBO_GLOBAL_TIMEOUT_REASON), true);
  assert.equal(isComboGlobalTimeoutReason(COMBO_PER_MODEL_TIMEOUT_REASON), false);
});

test("classifyComboTimeoutAbort inspects signal reasons behind a generic AbortError", () => {
  const generic = new DOMException("The operation was aborted", "AbortError");
  const perModel = new AbortController();
  perModel.abort(new Error(COMBO_PER_MODEL_TIMEOUT_REASON));
  const global = new AbortController();
  global.abort(COMBO_GLOBAL_TIMEOUT_REASON);
  const live = new AbortController();

  assert.equal(classifyComboTimeoutAbort(generic, null, undefined, live.signal), null);
  assert.equal(
    classifyComboTimeoutAbort(generic, null, perModel.signal)?.errorCode,
    "combo_target_timeout"
  );
  assert.equal(
    classifyComboTimeoutAbort(generic, perModel.signal, global.signal)?.errorCode,
    "combo_target_timeout",
    "signals are inspected in argument order"
  );
  assert.equal(
    classifyComboTimeoutAbort(generic, global.signal, perModel.signal)?.errorCode,
    "combo_global_timeout"
  );
  assert.equal(
    classifyComboTimeoutAbort(new Error(COMBO_GLOBAL_TIMEOUT_REASON), perModel.signal)?.errorCode,
    "combo_global_timeout",
    "an explicit error reason wins over signal reasons"
  );
  assert.equal(isComboTimeoutAbort(generic, perModel.signal), true);
});

test("classifyComboTimeoutAbort returns null for client disconnects and hedge cancellations", () => {
  const clientAbort = new AbortController();
  clientAbort.abort();
  const hedge = new AbortController();
  hedge.abort(new Error(COMBO_HEDGE_CANCELLED_REASON));

  assert.equal(classifyComboTimeoutAbort(COMBO_HEDGE_CANCELLED_REASON), null);
  assert.equal(classifyComboTimeoutAbort(new Error(COMBO_HEDGE_CANCELLED_REASON)), null);
  assert.equal(classifyComboTimeoutAbort(new Error("x"), hedge.signal), null);
  assert.equal(classifyComboTimeoutAbort(clientAbort.signal.reason, clientAbort.signal), null);
  assert.equal(classifyComboTimeoutAbort("request_signal_aborted"), null);
  assert.equal(classifyComboTimeoutAbort("client_closed"), null);
  assert.equal(classifyComboTimeoutAbort(undefined), null);
  assert.equal(classifyComboTimeoutAbort(null, null), null);
  assert.equal(isComboTimeoutAbort("client_closed"), false);
});

test("isRequestScopedUpstreamFailure treats combo timeout codes as request-scoped", () => {
  assert.equal(isRequestScopedUpstreamFailure({ code: "combo_target_timeout", status: 504 }), true);
  assert.equal(isRequestScopedUpstreamFailure({ code: "combo_global_timeout", status: 504 }), true);
});

// ── handleChatCore end-to-end ─────────────────────────────────────────────

for (const stream of [false, true]) {
  test(`chatCore logs a pre-headers combo per-model timeout as 504 (stream: ${stream})`, async () => {
    const result = await runPreHeadersAbort({
      stream,
      reason: new Error(COMBO_PER_MODEL_TIMEOUT_REASON),
    });

    assertAborted499Result(result);
    const log = await assertCallLog(504, "Combo target timeout");
    assertNoClientResponseLogged(log);
    const detail = latestCompletedDetail();
    assert.equal(detail?.status, 504);
    assert.equal(detail?.errorCode, "combo_target_timeout");
    assertNoPendingLeft();
  });
}

test("chatCore logs a pre-headers combo global timeout as 504", async () => {
  const result = await runPreHeadersAbort({
    stream: false,
    reason: new Error(COMBO_GLOBAL_TIMEOUT_REASON),
  });

  assertAborted499Result(result);
  await assertCallLog(504, "Combo global timeout");
  assert.equal(latestCompletedDetail()?.errorCode, "combo_global_timeout");
  assertNoPendingLeft();
});

test("chatCore logs a raw combo-per-model-timeout rejection (no AbortError name) as 504", async () => {
  globalThis.fetch = async () => {
    throw new Error(COMBO_PER_MODEL_TIMEOUT_REASON);
  };
  const result = await invoke({ stream: false, signal: new AbortController().signal });
  await flushAsyncSideEffects();

  assertAborted499Result(result);
  const log = await assertCallLog(504, "Combo target timeout");
  assertNoClientResponseLogged(log);
  const detail = latestCompletedDetail();
  assert.equal(detail?.status, 504);
  assert.equal(detail?.errorCode, "combo_target_timeout");
  assertNoPendingLeft();
});

test("chatCore logs a combo timeout during the non-streaming forced-SSE body drain as 504", async () => {
  const controller = new AbortController();
  const encoder = new TextEncoder();
  let firstChunkSent;
  const firstChunk = new Promise((resolve) => (firstChunkSent = resolve));
  globalThis.fetch = async () =>
    new Response(
      new ReadableStream({
        start(ctrl) {
          ctrl.enqueue(
            encoder.encode(
              'data: {"id":"1","object":"chat.completion.chunk","model":"gpt-4o-mini","choices":[{"index":0,"delta":{"content":"partial"}}]}\n\n'
            )
          );
          firstChunkSent();
        },
      }),
      { status: 200, headers: { "content-type": "text/event-stream" } }
    );

  const invocation = invoke({ stream: false, signal: controller.signal });
  await firstChunk;
  await new Promise((resolve) => setTimeout(resolve, 50));
  controller.abort(new Error(COMBO_PER_MODEL_TIMEOUT_REASON));
  const result = await invocation;
  await flushAsyncSideEffects();

  assertAborted499Result(result);
  const log = await assertCallLog(504, "Combo target timeout");
  assertNoClientResponseLogged(log);
  const detail = latestCompletedDetail();
  assert.equal(detail?.status, 504);
  assert.equal(detail?.errorCode, "combo_target_timeout");
  assertNoPendingLeft();
});

test("chatCore keeps a genuine client disconnect as 499 client_disconnected", async () => {
  const result = await runPreHeadersAbort({ stream: false, reason: undefined });

  assertAborted499Result(result);
  await assertCallLog(499, "Request aborted");
  const detail = latestCompletedDetail();
  assert.equal(detail?.status, 499);
  assert.equal(detail?.errorCode, "client_disconnected");
  assertNoPendingLeft();
});

test("chatCore keeps a hedge cancellation as 499, not 504", async () => {
  const result = await runPreHeadersAbort({
    stream: false,
    reason: new Error(COMBO_HEDGE_CANCELLED_REASON),
  });

  assertAborted499Result(result);
  await assertCallLog(499, "Request aborted");
  const detail = latestCompletedDetail();
  assert.equal(detail?.status, 499);
  assert.equal(detail?.errorCode, "client_disconnected");
  assertNoPendingLeft();
});

// ── concurrent requests on one connection ─────────────────────────────────

test("combo timeout on one request leaves a concurrent request on the same connection tracked", async () => {
  const { nthCall } = controlledFetch();
  const controllerA = new AbortController();
  const controllerB = new AbortController();
  const invocationA = invoke({ stream: false, signal: controllerA.signal, content: "request A" });
  const callA = await nthCall(1);
  const invocationB = invoke({ stream: false, signal: controllerB.signal, content: "request B" });
  await nthCall(2);

  controllerB.abort(new Error(COMBO_PER_MODEL_TIMEOUT_REASON));
  assertAborted499Result(await invocationB);
  await flushAsyncSideEffects();

  await assertCallLog(504, "Combo target timeout");
  const detail = latestCompletedDetail();
  assert.equal(detail?.status, 504);
  assert.equal(detail?.errorCode, "combo_target_timeout");
  assertOnlyOneRequestPending();

  callA.resolve(chatCompletionResponse());
  const resultA = await invocationA;
  await flushAsyncSideEffects();
  assert.equal(resultA.success, true);
  assertNoPendingLeft();
});

test("raw combo timeout rejection does not double-decrement a concurrent request's pending count", async () => {
  const { nthCall } = controlledFetch();
  const invocationA = invoke({
    stream: false,
    signal: new AbortController().signal,
    content: "request A",
  });
  const callA = await nthCall(1);
  // Request B's signal is never aborted: only its fetch rejects with the raw reason.
  const invocationB = invoke({
    stream: false,
    signal: new AbortController().signal,
    content: "request B",
  });
  const callB = await nthCall(2);
  callB.reject(new Error(COMBO_PER_MODEL_TIMEOUT_REASON));
  assertAborted499Result(await invocationB);
  await flushAsyncSideEffects();

  await assertCallLog(504, "Combo target timeout");
  assert.equal(latestCompletedDetail()?.errorCode, "combo_target_timeout");
  assertOnlyOneRequestPending();

  callA.resolve(chatCompletionResponse());
  const resultA = await invocationA;
  await flushAsyncSideEffects();
  assert.equal(resultA.success, true);
  assertNoPendingLeft();
});

// ── B-new: late abort after the request already released pending tracking ─

test("late client abort after a non-streaming 200 completion does not decrement pending again", async () => {
  globalThis.fetch = async () => chatCompletionResponse();
  const controller = new AbortController();
  const result = await invoke({ stream: false, signal: controller.signal });
  assert.equal(result.success, true);
  await flushAsyncSideEffects();
  assertNoPendingLeft();

  controller.abort();
  await flushAsyncSideEffects();
  assertNoPendingLeft();
});

test("late abort after a non-streaming 200 leaves a concurrent request on the same connection tracked", async () => {
  const { nthCall } = controlledFetch();
  const invocationA = invoke({
    stream: false,
    signal: new AbortController().signal,
    content: "request A",
  });
  const callA = await nthCall(1);
  const controllerB = new AbortController();
  const invocationB = invoke({ stream: false, signal: controllerB.signal, content: "request B" });
  (await nthCall(2)).resolve(chatCompletionResponse());
  assert.equal((await invocationB).success, true);
  await flushAsyncSideEffects();
  assertOnlyOneRequestPending();

  controllerB.abort();
  await flushAsyncSideEffects();
  assertOnlyOneRequestPending();

  callA.resolve(chatCompletionResponse());
  assert.equal((await invocationA).success, true);
  await flushAsyncSideEffects();
  assertNoPendingLeft();
});

test("late abort after an upstream error return leaves a concurrent request tracked", async () => {
  const { nthCall } = controlledFetch();
  const invocationA = invoke({
    stream: false,
    signal: new AbortController().signal,
    content: "request A",
  });
  const callA = await nthCall(1);
  const controllerB = new AbortController();
  const invocationB = invoke({ stream: false, signal: controllerB.signal, content: "request B" });
  (await nthCall(2)).resolve(
    new Response(JSON.stringify({ error: { message: "bad request" } }), {
      status: 400,
      headers: { "content-type": "application/json" },
    })
  );
  assert.equal((await invocationB).success, false);
  await flushAsyncSideEffects();
  assertOnlyOneRequestPending();

  // The plain decrement shifted A's (oldest) detail, so B's id is still tracked: a late
  // abort must not finalize it by id and drop the count below A's in-flight request.
  controllerB.abort();
  await flushAsyncSideEffects();
  assert.equal(getPendingRequests().byModel[MODEL_KEY], 1);
  assert.equal(getPendingRequests().byAccount[CONN_ID]?.[MODEL_KEY], 1);

  callA.resolve(chatCompletionResponse());
  assert.equal((await invocationA).success, true);
  await flushAsyncSideEffects();
  assert.equal(getPendingRequests().byModel[MODEL_KEY] ?? 0, 0);
  assert.equal(getPendingRequests().byAccount[CONN_ID]?.[MODEL_KEY] ?? 0, 0);
});

// ── Site 4: streaming, post-headers ───────────────────────────────────────

test("chatCore logs a post-headers streaming combo global timeout as 504 after the grace window", async () => {
  const controller = new AbortController();
  const encoder = new TextEncoder();
  const failures = [];
  globalThis.fetch = async (_url, init = {}) =>
    new Response(
      new ReadableStream({
        start(ctrl) {
          ctrl.enqueue(
            encoder.encode(
              'data: {"id":"1","object":"chat.completion.chunk","model":"gpt-4o-mini","choices":[{"index":0,"delta":{"content":"partial"}}]}\n\n'
            )
          );
          init.signal?.addEventListener("abort", () => ctrl.error(abortErrorFor(init.signal)), {
            once: true,
          });
        },
      }),
      { status: 200, headers: { "content-type": "text/event-stream" } }
    );

  const result = await invoke({
    stream: true,
    signal: controller.signal,
    onStreamFailure: (failure) => failures.push(failure),
  });
  assert.equal(result.success, true);
  const reader = result.response.body.getReader();
  // executeWithUpstreamStartTimeout detaches the fetch abort listener once headers arrive
  // (upstreamTimeouts.ts:339), so the upstream body never errors on abort; cancelling the
  // client reader is what tears down the stream and pipeWithDisconnect's stallTimer.
  try {
    const firstRead = await reader.read();
    assert.equal(firstRead.done, false);

    controller.abort(new Error(COMBO_GLOBAL_TIMEOUT_REASON));
    const failure = await waitFor(() => failures[0], STREAM_DISCONNECT_GRACE_PERIOD_MS + 10000);
    await reader.cancel().catch(() => {});
    await flushAsyncSideEffects();

    await assertCallLog(504, "Combo global timeout");
    const detail = latestCompletedDetail();
    assert.equal(detail?.status, 504);
    assert.equal(detail?.errorCode, "combo_global_timeout");
    assert.ok(failure, "expected onStreamFailure to fire");
    assert.equal(failure.status, 504);
    assert.equal(failure.code, "combo_global_timeout");
    assert.equal(isRequestScopedUpstreamFailure(failure), true);
    assertNoPendingLeft();
  } finally {
    await reader.cancel().catch(() => {});
  }
});
