// tests/unit/chatcore-non-streaming-response-body.test.ts
// Characterization of readNonStreamingResponseBody — the non-streaming body reader extracted from
// handleChatCore (chatCore god-file decomposition, #3501). Locks: the response.text() fallback path
// (non-stream, or non-SSE content type) and the SSE-drain path that concatenates chunks until the
// stream closes.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  readNonStreamingResponseBody,
  NonStreamingResponseTooLargeError,
} from "../../open-sse/handlers/chatCore/nonStreamingResponseBody.ts";

test("falls back to response.text() when upstream is not streaming", async () => {
  const out = await readNonStreamingResponseBody(new Response("hello"), "application/json", false);
  assert.equal(out, "hello");
});

test("falls back to response.text() for a non-SSE content type even when streaming", async () => {
  const out = await readNonStreamingResponseBody(new Response("plain"), "application/json", true);
  assert.equal(out, "plain");
});

test("drains an SSE stream chunk-by-chunk and concatenates until close", async () => {
  const enc = new TextEncoder();
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(enc.encode('data: {"a":1}\n\n'));
      controller.enqueue(enc.encode('data: {"b":2}\n\n'));
      controller.close();
    },
  });
  const response = new Response(body, { headers: { "Content-Type": "text/event-stream" } });
  const out = await readNonStreamingResponseBody(response, "text/event-stream", true);
  assert.ok(out.includes('"a":1'));
  assert.ok(out.includes('"b":2'));
});

test("returns after terminal SSE even when underlying cancel never resolves", async () => {
  const enc = new TextEncoder();
  let cancelled = false;
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(enc.encode('data: {"id":"x","choices":[{"delta":{"content":"ok"}}]}\n\n'));
      controller.enqueue(enc.encode("data: [DONE]\n\n"));
    },
    cancel() {
      cancelled = true;
      return new Promise(() => {});
    },
  });
  const response = new Response(body, { headers: { "Content-Type": "text/event-stream" } });

  const out = await Promise.race([
    readNonStreamingResponseBody(response, "text/event-stream", true),
    new Promise<string>((_, reject) =>
      setTimeout(() => reject(new Error("read timed out after terminal SSE")), 1000)
    ),
  ]);

  assert.ok(out.includes('"content":"ok"'));
  assert.ok(out.includes("[DONE]"));
  assert.equal(cancelled, true);
});

// #5152: bound the non-streaming buffer so a runaway upstream body cannot fill the V8 heap.

test("aborts and throws when an SSE stream exceeds the byte cap (no unbounded string)", async () => {
  const enc = new TextEncoder();
  let cancelled = false;
  const body = new ReadableStream({
    pull(controller) {
      // 1 KB chunks with no terminal signal — would grow forever without the cap.
      controller.enqueue(enc.encode("data: " + "x".repeat(1024) + "\n"));
    },
    cancel() {
      cancelled = true;
    },
  });
  const response = new Response(body, { headers: { "Content-Type": "text/event-stream" } });

  await assert.rejects(
    () => readNonStreamingResponseBody(response, "text/event-stream", true, 8 * 1024),
    (err) => err instanceof NonStreamingResponseTooLargeError && err.maxBytes === 8 * 1024
  );
  assert.equal(cancelled, true, "upstream reader must be cancelled on cap exceed");
});

test("an SSE stream within the cap still drains normally", async () => {
  const enc = new TextEncoder();
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(enc.encode('data: {"ok":1}\n\n'));
      controller.close();
    },
  });
  const response = new Response(body, { headers: { "Content-Type": "text/event-stream" } });
  const out = await readNonStreamingResponseBody(response, "text/event-stream", true, 1024 * 1024);
  assert.ok(out.includes('"ok":1'));
});

test("rejects a non-SSE response whose declared Content-Length exceeds the cap (no buffering)", async () => {
  const response = new Response("body-not-read", {
    headers: { "Content-Type": "application/json", "content-length": String(100 * 1024 * 1024) },
  });
  await assert.rejects(
    () => readNonStreamingResponseBody(response, "application/json", false, 1024 * 1024),
    (err) => err instanceof NonStreamingResponseTooLargeError
  );
});

test("aborts and cancels the upstream SSE reader immediately when signal aborts mid-drain", async () => {
  const enc = new TextEncoder();
  const controller = new AbortController();
  let cancelled = false;
  let chunkCount = 0;

  const body = new ReadableStream({
    pull(streamController) {
      chunkCount += 1;
      if (chunkCount === 1) {
        streamController.enqueue(enc.encode('data: {"a":1}\n\n'));
        setTimeout(() => controller.abort(new Error("combo safety timeout")), 20);
        return;
      }
      // Hang forever on chunk 2; cancel() also never resolves to verify we do not block on it.
      return new Promise(() => {});
    },
    cancel() {
      cancelled = true;
      return new Promise(() => {});
    },
  });
  const response = new Response(body, { headers: { "Content-Type": "text/event-stream" } });

  await assert.rejects(
    () =>
      readNonStreamingResponseBody(response, "text/event-stream", true, undefined, {
        signal: controller.signal,
      }),
    (err: Error) => err.message === "combo safety timeout"
  );
  assert.equal(cancelled, true, "upstream reader must be cancelled when signal aborts");
});

test("invokes onFirstData only on the first real SSE data event (ignoring comments, keepalives, and empty streams)", async () => {
  const enc = new TextEncoder();
  const events: string[] = [];

  // 1) Comment + keepalive + real data + second data
  const body = new ReadableStream({
    start(c) {
      events.push("enqueue:comment");
      c.enqueue(enc.encode(": keep-alive\n\n"));
      events.push("enqueue:ping");
      c.enqueue(enc.encode("event: ping\ndata: {}\n\n"));
      events.push("enqueue:data1");
      c.enqueue(enc.encode('data: {"id":"1","choices":[{"delta":{"content":"hi"}}]}\n\n'));
      events.push("enqueue:data2");
      c.enqueue(enc.encode("data: [DONE]\n\n"));
      c.close();
    },
  });
  const response = new Response(body, { headers: { "Content-Type": "text/event-stream" } });
  let firstDataCount = 0;
  await readNonStreamingResponseBody(response, "text/event-stream", true, undefined, {
    onFirstData: () => {
      firstDataCount += 1;
    },
  });
  assert.equal(firstDataCount, 1, "onFirstData must be called exactly once on real SSE data");

  // 2) Comment-only / empty SSE stream must NOT invoke onFirstData
  let emptyFirstData = false;
  const emptySse = new Response(
    new ReadableStream({
      start(c) {
        c.enqueue(enc.encode(": keep-alive\n\n"));
        c.close();
      },
    }),
    { headers: { "Content-Type": "text/event-stream" } }
  );
  await readNonStreamingResponseBody(emptySse, "text/event-stream", true, undefined, {
    onFirstData: () => {
      emptyFirstData = true;
    },
  });
  assert.equal(emptyFirstData, false, "comment-only SSE stream must not trigger onFirstData");
});
