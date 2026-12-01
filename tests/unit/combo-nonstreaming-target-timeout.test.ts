import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

if (!process.env.DATA_DIR) {
  process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-nonstreaming-timeout-"));
}
process.env.DISABLE_SQLITE_AUTO_BACKUP ??= "true";

const { buildTargetTimeoutRunner, drainLastTimeoutContexts, COMBO_TARGET_TIMEOUT_CODE } =
  await import("../../open-sse/services/combo/targetTimeoutRunner.ts");
const { disarmComboTargetTimeout } =
  await import("../../open-sse/services/combo/comboAbortReasons.ts");
const { readNonStreamingResponseBody } =
  await import("../../open-sse/handlers/chatCore/nonStreamingResponseBody.ts");
const { handleComboChat } = await import("../../open-sse/services/combo.ts");

const noopLog = { warn() {}, info() {}, error() {}, debug() {} };

function createChildAbortController(parentSignal?: AbortSignal | null): {
  controller: AbortController;
  cleanup: () => void;
} {
  const controller = new AbortController();
  if (!parentSignal) {
    return { controller, cleanup() {} };
  }
  if (parentSignal.aborted) {
    controller.abort(parentSignal.reason);
    return { controller, cleanup() {} };
  }
  const onAbort = () => controller.abort(parentSignal.reason);
  parentSignal.addEventListener("abort", onAbort, { once: true });
  return {
    controller,
    cleanup: () => parentSignal.removeEventListener("abort", onAbort),
  };
}

test("nonStreamingTargetTimeoutMs aborts slow forced-SSE drain after onFirstData disarms startup timer", async () => {
  drainLastTimeoutContexts();
  const encoder = new TextEncoder();
  let streamCancelled = false;
  let firstDataDisarmed = false;
  let abortedAtMs = 0;
  const startedAtMs = Date.now();

  const runner = buildTargetTimeoutRunner({
    comboTargetTimeoutMs: 40,
    comboNonStreamingTargetTimeoutMs: 120,
    log: noopLog,
    handleSingleModel: async (_body, _model, target) => {
      const parentSignal = target?.modelAbortSignal;
      const { controller: streamController, cleanup } = createChildAbortController(parentSignal);
      parentSignal?.addEventListener(
        "abort",
        () => {
          abortedAtMs = Date.now() - startedAtMs;
        },
        { once: true }
      );

      let chunkTimer: ReturnType<typeof setTimeout> | undefined;
      const stream = new ReadableStream<Uint8Array>({
        start(ctrl) {
          chunkTimer = setTimeout(() => {
            ctrl.enqueue(
              encoder.encode('data: {"id":"1","choices":[{"delta":{"content":"partial"}}]}\n\n')
            );
          }, 10);
        },
        cancel() {
          streamCancelled = true;
          clearTimeout(chunkTimer);
        },
      });

      const sseResponse = new Response(stream, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });

      try {
        await readNonStreamingResponseBody(sseResponse, "text/event-stream", true, undefined, {
          signal: streamController.signal,
          onFirstData: () => {
            firstDataDisarmed = true;
            // Mirror chatCore.ts: fires on both parent and child derived signals.
            disarmComboTargetTimeout(parentSignal);
            disarmComboTargetTimeout(streamController.signal);
          },
        });
        return new Response("unexpected completion", { status: 200 });
      } finally {
        cleanup();
      }
    },
  });

  const res = await runner({ stream: false }, "inferx/google/gemma-4-31b-it");
  assert.equal(res.status, 504);
  const body = await res.json();
  assert.equal(body?.error?.code, COMBO_TARGET_TIMEOUT_CODE);
  assert.equal(firstDataDisarmed, true, "onFirstData must have fired to disarm startup timeout");
  assert.equal(
    streamCancelled,
    true,
    "upstream SSE stream must be cancelled on completion timeout"
  );
  assert.ok(
    abortedAtMs >= 80,
    `expected target to survive past 40ms startup timeout until ~120ms cap, aborted at ${abortedAtMs}ms`
  );

  const contexts = drainLastTimeoutContexts();
  assert.equal(contexts.length, 1);
  assert.equal(contexts[0].timeoutMs, 120);
});

test("handleComboChat fails over from slow forced-SSE Target 1 to fast Target 2 within single request", async () => {
  const attempts: string[] = [];
  const startedAtMs = Date.now();

  const response = await handleComboChat({
    body: {
      model: "gemma-4-combo",
      stream: false,
      messages: [{ role: "user", content: "Summarize" }],
    },
    combo: {
      name: "gemma-4-combo-nonstreaming-test",
      strategy: "priority",
      models: ["slow-provider/gemma-4-31b-it", "fast-provider/gemma-4-31b-it"],
      config: {
        maxRetries: 1,
        retryDelayMs: 10,
        fallbackDelayMs: 0,
        failoverBeforeRetry: true,
        targetTimeoutMs: 40,
        nonStreamingTargetTimeoutMs: 100,
      },
    },
    handleSingleModel: async (_body, modelStr, target) => {
      attempts.push(modelStr);
      if (modelStr.startsWith("slow-provider/")) {
        // Simulate first SSE chunk arriving before startup timeout (disarming targetTimeoutMs)
        // followed by a sluggish generation that exceeds nonStreamingTargetTimeoutMs.
        const firstChunkTimer = setTimeout(() => {
          disarmComboTargetTimeout(target?.modelAbortSignal);
        }, 10);
        return new Promise<Response>((resolve) => {
          const doneTimer = setTimeout(() => {
            clearTimeout(firstChunkTimer);
            resolve(new Response("too late", { status: 200 }));
          }, 500);
          target?.modelAbortSignal?.addEventListener(
            "abort",
            () => {
              clearTimeout(firstChunkTimer);
              clearTimeout(doneTimer);
              resolve(new Response(null, { status: 499 }));
            },
            { once: true }
          );
        });
      }

      return new Response(
        JSON.stringify({
          id: "ok-target-2",
          model: modelStr,
          choices: [{ message: { role: "assistant", content: "from fast target" } }],
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    },
    isModelAvailable: async () => true,
    log: noopLog,
    settings: null,
    allCombos: null,
  });

  const elapsedMs = Date.now() - startedAtMs;
  assert.equal(response.status, 200);
  const payload = await response.json();
  assert.equal(payload.id, "ok-target-2");
  assert.deepEqual(attempts, ["slow-provider/gemma-4-31b-it", "fast-provider/gemma-4-31b-it"]);
  assert.ok(elapsedMs < 400, `expected fast failover before 400ms, took ${elapsedMs}ms`);
});

test("forced-SSE non-streaming response completing between targetTimeoutMs and nonStreamingTargetTimeoutMs succeeds", async () => {
  const encoder = new TextEncoder();

  const runner = buildTargetTimeoutRunner({
    comboTargetTimeoutMs: 40,
    comboNonStreamingTargetTimeoutMs: 220,
    log: noopLog,
    handleSingleModel: async (_body, _model, target) => {
      const parentSignal = target?.modelAbortSignal;
      const { controller: streamController, cleanup } = createChildAbortController(parentSignal);

      const stream = new ReadableStream<Uint8Array>({
        start(ctrl) {
          setTimeout(() => {
            ctrl.enqueue(
              encoder.encode('data: {"id":"1","choices":[{"delta":{"content":"hello "}}]}\n\n')
            );
          }, 10);
          setTimeout(() => {
            ctrl.enqueue(
              encoder.encode(
                'data: {"id":"1","choices":[{"delta":{"content":"world"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'
              )
            );
            ctrl.close();
          }, 80);
        },
      });

      const sseResponse = new Response(stream, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });

      try {
        const payload = await readNonStreamingResponseBody(
          sseResponse,
          "text/event-stream",
          true,
          undefined,
          {
            signal: streamController.signal,
            onFirstData: () => {
              disarmComboTargetTimeout(parentSignal);
              disarmComboTargetTimeout(streamController.signal);
            },
          }
        );
        return new Response(payload, {
          status: 200,
          headers: { "content-type": "text/plain" },
        });
      } finally {
        cleanup();
      }
    },
  });

  const res = await runner({ stream: false }, "inferx/google/gemma-4-31b-it");
  assert.equal(res.status, 200);
  const bodyText = await res.text();
  assert.match(bodyText, /"content":"hello "/);
  assert.match(bodyText, /"content":"world"/);
});

test("streaming requests (stream: true) remain unaffected after startup disarm past nonStreamingTargetTimeoutMs", async () => {
  let sawAbort = false;

  const runner = buildTargetTimeoutRunner({
    comboTargetTimeoutMs: 40,
    comboNonStreamingTargetTimeoutMs: 70,
    log: noopLog,
    handleSingleModel: async (_body, _model, target) => {
      target?.modelAbortSignal?.addEventListener("abort", () => {
        sawAbort = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 10));
      disarmComboTargetTimeout(target?.modelAbortSignal);
      await new Promise((resolve) => setTimeout(resolve, 130));
      return new Response("streamed-ok", { status: 200 });
    },
  });

  const res = await runner({ stream: true }, "inferx/google/gemma-4-31b-it");
  assert.equal(res.status, 200);
  assert.equal(await res.text(), "streamed-ok");
  assert.equal(sawAbort, false);
});

test("nonStreamingTargetTimeoutMs <= targetTimeoutMs enforces the tighter completion cap with or without onFirstData", async () => {
  const runner = buildTargetTimeoutRunner({
    comboTargetTimeoutMs: 250,
    comboNonStreamingTargetTimeoutMs: 45,
    log: noopLog,
    handleSingleModel: (_body, _model, target) =>
      new Promise<Response>((resolve) => {
        target?.modelAbortSignal?.addEventListener(
          "abort",
          () => resolve(new Response(null, { status: 599 })),
          { once: true }
        );
      }),
  });

  // Scenario A: no onFirstData ever arrives — initial timer still caps at 45ms, not 250ms.
  const startNoDisarm = Date.now();
  const resNoDisarm = await runner({ stream: false }, "m");
  const elapsedNoDisarm = Date.now() - startNoDisarm;
  assert.equal(resNoDisarm.status, 504);
  assert.ok(
    elapsedNoDisarm < 180,
    `expected cap near 45ms without disarm, got ${elapsedNoDisarm}ms`
  );

  // Scenario B: onFirstData fires at 10ms — remaining budget still aborts around 45ms total.
  const runnerWithDisarm = buildTargetTimeoutRunner({
    comboTargetTimeoutMs: 250,
    comboNonStreamingTargetTimeoutMs: 45,
    log: noopLog,
    handleSingleModel: (_body, _model, target) =>
      new Promise<Response>((resolve) => {
        const timer = setTimeout(() => {
          disarmComboTargetTimeout(target?.modelAbortSignal);
        }, 10);
        target?.modelAbortSignal?.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            resolve(new Response(null, { status: 599 }));
          },
          { once: true }
        );
      }),
  });

  const startWithDisarm = Date.now();
  const resWithDisarm = await runnerWithDisarm({ stream: false }, "m");
  const elapsedWithDisarm = Date.now() - startWithDisarm;
  assert.equal(resWithDisarm.status, 504);
  assert.ok(
    elapsedWithDisarm < 180,
    `expected cap near 45ms with disarm, got ${elapsedWithDisarm}ms`
  );
});
