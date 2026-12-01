import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-post-terminal-"));
process.env.DATA_DIR = TEST_DATA_DIR;
const core = await import("../../src/lib/db/core.ts");

const { createSSEStream } = await import("../../open-sse/utils/stream.ts");

test.after(() => {
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});
const { FORMATS } = await import("../../open-sse/translator/formats.ts");
const { createStreamController, createDisconnectAwareStream, pipeWithDisconnect } =
  await import("../../open-sse/utils/streamHandler.ts");
const { finalizeStreamRequestLog } =
  await import("../../open-sse/utils/streamFailureFinalization.ts");
const {
  trackPendingRequest,
  finalizePendingRequestById,
  clearPendingRequests,
  getPendingRequests,
  getCompletedDetails,
} = await import("../../src/lib/usage/usageHistory.ts");
const { getDbInstance } = await import("../../src/lib/db/core.ts");
const { writeCallArtifact } = await import("../../src/lib/usage/callLogArtifacts.ts");

const MODEL = "gpt-5.4";
const PROVIDER = "codex";
const CONNECTION_ID = "conn-post-terminal-test";
const MODEL_KEY = `${MODEL} (${PROVIDER})`;
const encoder = new TextEncoder();

function startPending(connectionId = CONNECTION_ID): string {
  const id = trackPendingRequest(MODEL, PROVIDER, connectionId, true, {
    clientEndpoint: "/v1/chat/completions",
  });
  assert.ok(id, "trackPendingRequest must return a pendingRequestId");
  return id;
}

function pendingIds(connectionId = CONNECTION_ID): string[] {
  const details = getPendingRequests().details[connectionId]?.[MODEL_KEY] || [];
  return details.map((d) => d.id);
}

test("post-terminal reader.cancel before upstream EOF finalizes pendingById once without touching sibling", async () => {
  clearPendingRequests();
  const id1 = startPending();
  const siblingId = startPending();

  let disconnectCalls = 0;
  const upstream = new ReadableStream<Uint8Array>({
    start(ctrl) {
      ctrl.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n'));
      ctrl.enqueue(encoder.encode('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n'));
      ctrl.enqueue(encoder.encode("data: [DONE]\n\n"));
      // Deliberately keep upstream open (no ctrl.close()) to model slow upstream EOF after [DONE].
    },
  });

  const controller = createStreamController({
    provider: PROVIDER,
    model: MODEL,
    connectionId: CONNECTION_ID,
    pendingRequestId: id1,
    clientResponseFormat: FORMATS.OPENAI,
    onDisconnect: () => {
      disconnectCalls++;
    },
  });

  const stream = pipeWithDisconnect(
    new Response(upstream),
    createSSEStream({
      mode: "passthrough",
      provider: PROVIDER,
      model: MODEL,
      connectionId: CONNECTION_ID,
      pendingRequestId: id1,
      clientResponseFormat: FORMATS.OPENAI,
    }),
    controller
  );

  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let seenDone = false;
  while (!seenDone) {
    const { done, value } = await reader.read();
    if (done) break;
    if (decoder.decode(value).includes('"finish_reason":"stop"')) seenDone = true;
  }
  assert.equal(seenDone, true);

  // Client hangs up immediately after terminal frame while upstream stays open.
  await reader.cancel("client_closed_after_done");
  controller.handleDisconnect("late_signal_after_cancel");

  assert.equal(disconnectCalls, 0, "post-terminal cancel must complete, not invoke onDisconnect");
  assert.equal(getPendingRequests().byModel[MODEL_KEY], 1);
  assert.deepEqual(pendingIds(), [siblingId]);
});

test("post-terminal clientAbortSignal abort clears pendingById without clobbering sibling", async () => {
  clearPendingRequests();
  const id1 = startPending();
  const siblingId = startPending();
  const clientAbort = new AbortController();

  const controller = createStreamController({
    provider: PROVIDER,
    model: MODEL,
    connectionId: CONNECTION_ID,
    pendingRequestId: id1,
    clientResponseFormat: FORMATS.OPENAI,
    clientAbortSignal: clientAbort.signal,
  });

  const upstream = new ReadableStream<Uint8Array>({
    start(ctrl) {
      ctrl.enqueue(encoder.encode("data: [DONE]\n\n"));
    },
  });

  const stream = pipeWithDisconnect(new Response(upstream), new TransformStream(), controller);
  const reader = stream.getReader();
  const first = await reader.read();
  assert.equal(first.done, false);

  clientAbort.abort("client_socket_closed");
  await new Promise((r) => setTimeout(r, 15));

  assert.equal(controller.isPendingRequestCleared(), true);
  assert.deepEqual(pendingIds(), [siblingId]);
  await reader.cancel("done").catch(() => {});
});

test("post-terminal upstream error in pull() after clientTerminalSeen finalizes pending cleanly", async () => {
  clearPendingRequests();
  const id1 = startPending();
  const siblingId = startPending();
  let onErrorCalls = 0;

  const controller = createStreamController({
    provider: PROVIDER,
    model: MODEL,
    connectionId: CONNECTION_ID,
    pendingRequestId: id1,
    clientResponseFormat: FORMATS.OPENAI,
    onError: () => {
      onErrorCalls++;
      return true;
    },
  });

  let chunkCount = 0;
  const readable = new ReadableStream<Uint8Array>({
    pull(ctrl) {
      chunkCount += 1;
      if (chunkCount === 1) {
        ctrl.enqueue(encoder.encode("data: [DONE]\n\n"));
        return;
      }
      ctrl.error(new Error("late upstream reset"));
    },
  });

  const wrapped = createDisconnectAwareStream(
    {
      readable,
      writable: new WritableStream(),
    },
    controller
  );

  const reader = wrapped.getReader();
  const r1 = await reader.read();
  assert.equal(r1.done, false);
  const r2 = await reader.read();
  assert.equal(r2.done, true);

  assert.equal(onErrorCalls, 0);
  assert.equal(controller.isPendingRequestCleared(), true);
  assert.deepEqual(pendingIds(), [siblingId]);
});

test("pre-terminal client cancel STILL invokes onDisconnect and clears own pending entry once", async () => {
  clearPendingRequests();
  const id1 = startPending();
  const siblingId = startPending();
  let disconnectReason: string | null = null;

  const controller = createStreamController({
    provider: PROVIDER,
    model: MODEL,
    connectionId: CONNECTION_ID,
    pendingRequestId: id1,
    clientResponseFormat: FORMATS.OPENAI,
    onDisconnect: (ev) => {
      disconnectReason = ev.reason;
    },
  });

  const stream = pipeWithDisconnect(
    new Response(
      new ReadableStream({
        start(ctrl) {
          ctrl.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n'));
        },
      })
    ),
    createSSEStream({
      mode: "passthrough",
      provider: PROVIDER,
      model: MODEL,
      connectionId: CONNECTION_ID,
      pendingRequestId: id1,
    }),
    controller
  );

  const reader = stream.getReader();
  await reader.read();
  await reader.cancel("client_aborted_midstream");

  assert.equal(disconnectReason, "client_aborted_midstream");
  assert.equal(getPendingRequests().byModel[MODEL_KEY], 1);
  assert.deepEqual(pendingIds(), [siblingId]);
});

test("createSSEStream cancel() cleans standalone streams and defers when onComplete/onFailure owns lifecycle", async () => {
  clearPendingRequests();
  const standaloneId = startPending();
  const managedId = startPending();
  const untouchedSiblingId = startPending();

  // Standalone createSSEStream (no onComplete/onFailure): cancel releases its pendingById entry
  const standalone = createSSEStream({
    mode: "passthrough",
    provider: PROVIDER,
    model: MODEL,
    connectionId: CONNECTION_ID,
    pendingRequestId: standaloneId,
  });
  await standalone.readable.cancel("caller_cancelled");
  assert.deepEqual(pendingIds(), [managedId, untouchedSiblingId]);

  // Caller-managed createSSEStream (onComplete supplied, e.g. chatCore grace handler):
  // cancel does NOT prematurely evict managedId before caller grace finalization
  const managed = createSSEStream({
    mode: "passthrough",
    provider: PROVIDER,
    model: MODEL,
    connectionId: CONNECTION_ID,
    pendingRequestId: managedId,
    onComplete: () => {},
  });
  await managed.readable.cancel("managed_cancelled");
  assert.deepEqual(pendingIds(), [managedId, untouchedSiblingId]);

  // Clean up managedId explicitly and verify late flush-log finalization does not evict sibling
  finalizePendingRequestById(managedId, { status: 200 });
  finalizeStreamRequestLog({
    pendingRequestId: managedId,
    model: MODEL,
    provider: PROVIDER,
    connectionId: CONNECTION_ID,
    status: 200,
  });
  assert.deepEqual(pendingIds(), [untouchedSiblingId]);
});

test("post-terminal cancel through unowned inner translation stream (e.g. GLM) never double-decrements sibling", async () => {
  clearPendingRequests();
  const ownedId = startPending();
  const siblingId = startPending();

  const upstream = new ReadableStream<Uint8Array>({
    start(ctrl) {
      ctrl.enqueue(encoder.encode('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n'));
    },
  });

  // Inner transform mirrors glm.ts: carries model + provider, NO pendingRequestId / callbacks.
  const innerUnownedTransform = createSSEStream({
    mode: "passthrough",
    provider: PROVIDER,
    model: MODEL,
    clientResponseFormat: FORMATS.OPENAI,
  });

  const controller = createStreamController({
    provider: PROVIDER,
    model: MODEL,
    connectionId: CONNECTION_ID,
    pendingRequestId: ownedId,
    clientResponseFormat: FORMATS.OPENAI,
  });

  const stream = pipeWithDisconnect(new Response(upstream), innerUnownedTransform, controller);
  const reader = stream.getReader();
  await reader.read();
  await reader.cancel("post_terminal_glm_cancel");

  assert.equal(getPendingRequests().byModel[MODEL_KEY], 1);
  assert.deepEqual(pendingIds(), [siblingId]);
});

test("post-terminal cleanup-only finalization skips sibling artifact enrichment", async () => {
  clearPendingRequests();

  const ts = new Date().toISOString();
  const artifactRef = writeCallArtifact(
    {
      schemaVersion: 5 as const,
      summary: {
        id: "sibling-log-1",
        timestamp: ts,
        method: "POST",
        path: "/v1/chat/completions",
        status: 200,
        model: MODEL,
        requestedModel: null,
      },
      responseBody: { secret: "sibling-response-must-not-leak" },
      pipeline: {
        providerResponse: { id: "sibling-provider-resp" },
        clientResponse: { id: "sibling-client-resp" },
      },
    } as never,
    "sibling-log-1.json"
  );
  assert.ok(artifactRef, "sibling artifact must be written");

  const db = getDbInstance();
  db.prepare(
    `INSERT INTO call_logs (id, timestamp, method, path, status, model, provider, connection_id, artifact_relpath)
     VALUES (?, ?, 'POST', '/v1/chat/completions', 200, ?, ?, ?, ?)`
  ).run("sibling-log-1", ts, MODEL, PROVIDER, CONNECTION_ID, artifactRef.relPath);

  const id = startPending();
  const controller = createStreamController({
    provider: PROVIDER,
    model: MODEL,
    connectionId: CONNECTION_ID,
    pendingRequestId: id,
    clientResponseFormat: FORMATS.OPENAI,
  });
  controller.markClientTerminalSeen();
  controller.handleDisconnect("post_terminal_early_close");

  // Allow microtasks / async hooks to settle — maybeEnrichCompletedDetail must NOT attach sibling payload.
  await new Promise((r) => setTimeout(r, 30));

  const detail = getCompletedDetails().get(id);
  assert.ok(detail, "completed detail should exist");
  assert.equal(detail.status, 200);
  assert.equal(detail.providerResponse, undefined);
  assert.equal(detail.clientResponse, undefined);
});
