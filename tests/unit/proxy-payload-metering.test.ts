import test from "node:test";
import assert from "node:assert/strict";
import {
  meterPayloadAttempt,
  submittedBodyBytes,
} from "../../open-sse/utils/proxyPayloadMetering.ts";

// Pure transport seam: no network, timers, database, processes or credentials.
test("null bodies complete without wrapping the original response", { timeout: 1000 }, async () => {
  for (const status of [200, 204, 304]) {
    const upstream = new Response(null, { status, headers: { "x-fixture": "no-body" } });
    const deltas: Array<Record<string, number>> = [];
    const response = await meterPayloadAttempt(
      async () => upstream,
      "fixture",
      {},
      (delta) => deltas.push(delta)
    );
    assert.equal(response, upstream);
    assert.equal(response.body, null);
    assert.equal(response.headers.get("x-fixture"), "no-body");
    assert.deepEqual(deltas, [
      { attempts: 1, uploadBytes: 0, knownUploadAttempts: 1 },
      { completedDownloads: 1 },
    ]);
  }
});

test(
  "submitted upload uses UTF-8 bytes and does not inspect unknown streams",
  { timeout: 1000 },
  () => {
    assert.equal(submittedBodyBytes("https://fixture.invalid", { body: "é🙂" }), 6);
    let pulls = 0;
    const body = new ReadableStream(
      {
        pull() {
          pulls++;
        },
      },
      { highWaterMark: 0 }
    );
    assert.equal(submittedBodyBytes("https://fixture.invalid", { body }), null);
    assert.equal(pulls, 0);
  }
);

test(
  "response is counted only as consumed and retains identity on partial cancellation",
  { timeout: 1000 },
  async () => {
    const deltas: Array<Record<string, number>> = [];
    let pulls = 0;
    let cancelled: unknown;
    const upstream = new Response(
      new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            pulls++;
            controller.enqueue(new Uint8Array([1, 2, 3]));
          },
          cancel(reason) {
            cancelled = reason;
          },
        },
        { highWaterMark: 0 }
      ),
      { status: 429, headers: { "x-fixture": "yes" } }
    );
    Object.defineProperty(upstream, "url", { value: "https://fixture.invalid/final" });
    Object.defineProperty(upstream, "redirected", { value: true });
    const result = await meterPayloadAttempt(
      async () => upstream,
      "fixture",
      { body: "é🙂" },
      (d) => deltas.push(d)
    );
    await Promise.resolve();
    assert.equal(pulls, 0);
    assert.equal(result.url, upstream.url);
    assert.equal(result.redirected, true);
    assert.equal(result.status, 429);
    assert.equal(result.headers.get("x-fixture"), "yes");
    const reader = result.body!.getReader();
    assert.deepEqual((await reader.read()).value, new Uint8Array([1, 2, 3]));
    await reader.cancel("stop");
    assert.equal(cancelled, "stop");
    assert.deepEqual(deltas, [
      { attempts: 1, uploadBytes: 6, knownUploadAttempts: 1 },
      { downloadBytes: 3 },
      { cancelledDownloads: 1 },
    ]);
  }
);

test(
  "EOF, errors, failed sends and unknown uploads remain distinguishable",
  { timeout: 1000 },
  async () => {
    const deltas: Array<Record<string, number>> = [];
    const record = (d: Record<string, number>) => deltas.push(d);
    const result = await meterPayloadAttempt(
      async () => new Response("é🙂"),
      "fixture",
      {},
      record
    );
    assert.equal(await result.text(), "é🙂");
    assert.deepEqual(deltas, [
      { attempts: 1, uploadBytes: 0, knownUploadAttempts: 1 },
      { downloadBytes: 6 },
      { completedDownloads: 1 },
    ]);
    const failure = new Error("fixture failure");
    await assert.rejects(
      meterPayloadAttempt(
        async () => {
          throw failure;
        },
        "fixture",
        { body: new FormData() },
        record
      ),
      (e) => e === failure
    );
    assert.deepEqual(deltas.slice(-2), [
      { attempts: 1, uploadBytes: 0, knownUploadAttempts: 0 },
      { failedAttempts: 1 },
    ]);
    const errored = await meterPayloadAttempt(
      async () =>
        new Response(
          new ReadableStream(
            {
              pull(c) {
                c.error(failure);
              },
            },
            { highWaterMark: 0 }
          )
        ),
      "fixture",
      {},
      record
    );
    await assert.rejects(errored.text(), (e) => e === failure);
    assert.deepEqual(deltas.at(-1), { erroredDownloads: 1 });
  }
);

test(
  "supported byte bodies use the supplied view and unknown Request bodies stay unread",
  { timeout: 1000 },
  () => {
    const bytes = new Uint8Array(10);
    assert.equal(submittedBodyBytes("fixture", { body: bytes.subarray(2, 5) }), 3);
    assert.equal(submittedBodyBytes("fixture", { body: new DataView(bytes.buffer, 2, 4) }), 4);
    assert.equal(submittedBodyBytes("fixture", { body: bytes.buffer }), 10);
    assert.equal(submittedBodyBytes("fixture", { body: new Blob(["é"]) }), 2);
    assert.equal(submittedBodyBytes("fixture", { body: new URLSearchParams({ q: "é" }) }), 8);
    const req = new Request("https://fixture.invalid", { method: "POST", body: "abc" });
    assert.equal(submittedBodyBytes(req), null);
    assert.equal(req.bodyUsed, false);
  }
);

test(
  "cancellation during a pending read forwards once without charging discarded bytes",
  { timeout: 1000 },
  async () => {
    let started!: () => void;
    const ready = new Promise<void>((resolve) => {
      started = resolve;
    });
    let resolvePull!: () => void;
    const pending = new Promise<void>((resolve) => {
      resolvePull = resolve;
    });
    let cancels = 0;
    const source = new ReadableStream<Uint8Array>(
      {
        pull() {
          started();
          return pending;
        },
        cancel() {
          cancels++;
          resolvePull();
        },
      },
      { highWaterMark: 0 }
    );
    const deltas: Array<Record<string, number>> = [];
    const result = await meterPayloadAttempt(
      async () => new Response(source),
      "fixture",
      {},
      (d) => deltas.push(d)
    );
    const reader = result.body!.getReader();
    const read = reader.read();
    await ready;
    await reader.cancel("pending cancel");
    assert.equal((await read).done, true);
    assert.equal(cancels, 1);
    assert.deepEqual(deltas, [
      { attempts: 1, uploadBytes: 0, knownUploadAttempts: 1 },
      { cancelledDownloads: 1 },
    ]);
  }
);

test(
  "Request input abort is observed when init omits signal without consuming its body",
  { timeout: 1000 },
  async () => {
    const abort = new AbortController();
    const input = new Request("https://fixture.invalid", {
      method: "POST",
      body: "abc",
      signal: abort.signal,
    });
    const deltas: Array<Record<string, number>> = [];
    let reads = 0;
    const response = await meterPayloadAttempt(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>(
            {
              pull(c) {
                reads++;
                c.enqueue(new Uint8Array([1]));
              },
            },
            { highWaterMark: 0 }
          )
        ),
      input,
      {},
      (d) => deltas.push(d)
    );
    abort.abort();
    assert.equal(reads, 0);
    assert.equal(input.bodyUsed, false);
    assert.deepEqual(deltas, [
      { attempts: 1, uploadBytes: 0, knownUploadAttempts: 0 },
      { cancelledDownloads: 1 },
    ]);
    await response.body!.cancel();
    assert.equal(deltas.length, 2);
  }
);

test(
  "metered response body supports BYOB readers, pooled Buffers, subarrays, and lazy pulling",
  { timeout: 2000 },
  async () => {
    const deltas: Array<Record<string, number>> = [];
    let pulls = 0;
    const chunks: Uint8Array[] = [
      new Uint8Array(0), // empty chunk must be skipped without failing byte stream
      Buffer.from("hello "), // pooled Node Buffer (non-detachable ArrayBuffer)
      new Uint8Array(new TextEncoder().encode("world!")),
    ];
    const upstream = new Response(
      new ReadableStream<Uint8Array>(
        {
          pull(c) {
            pulls++;
            const next = chunks.shift();
            if (next) c.enqueue(next);
            else c.close();
          },
        },
        { highWaterMark: 0 }
      )
    );
    const result = await meterPayloadAttempt(
      async () => upstream,
      "fixture",
      {},
      (d) => deltas.push(d)
    );
    await Promise.resolve();
    assert.equal(pulls, 0, "byte stream wrapper must preserve highWaterMark: 0 lazy pulling");

    const byobReader = result.body!.getReader({ mode: "byob" });
    const received: number[] = [];
    // Read through a subarray with non-zero byteOffset into a sentinel-filled buffer
    while (true) {
      const backing = new Uint8Array(9).fill(0xff);
      const view = backing.subarray(2, 5); // 3-byte window inside backing
      const { value, done } = await byobReader.read(view);
      if (done) {
        assert.equal(value?.byteLength ?? 0, 0);
        break;
      }
      assert.ok(value.byteLength > 0 && value.byteLength <= 3);
      // Bytes outside [2..5) must stay untouched
      const after = new Uint8Array(value.buffer);
      assert.equal(after[0], 0xff);
      assert.equal(after[1], 0xff);
      assert.equal(after[5], 0xff);
      received.push(...value);
    }
    assert.equal(new TextDecoder().decode(new Uint8Array(received)), "hello world!");
    const downloadTotal = deltas.reduce((sum, d) => sum + (d.downloadBytes ?? 0), 0);
    assert.equal(downloadTotal, 12);
    assert.deepEqual(deltas.at(-1), { completedDownloads: 1 });
  }
);

test(
  "BYOB partial read cancellation only counts delivered bytes and forwards cancel once",
  { timeout: 2000 },
  async () => {
    const deltas: Array<Record<string, number>> = [];
    let cancels = 0;
    const upstream = new Response(
      new ReadableStream<Uint8Array>(
        {
          pull(c) {
            c.enqueue(Buffer.from("0123456789"));
          },
          cancel() {
            cancels++;
          },
        },
        { highWaterMark: 0 }
      )
    );
    const result = await meterPayloadAttempt(
      async () => upstream,
      "fixture",
      {},
      (d) => deltas.push(d)
    );
    const byobReader = result.body!.getReader({ mode: "byob" });
    const { value, done } = await byobReader.read(new Uint8Array(4));
    assert.equal(done, false);
    assert.equal(new TextDecoder().decode(value), "0123");
    await byobReader.cancel("stop-byob");
    assert.equal(cancels, 1);
    assert.deepEqual(deltas, [
      { attempts: 1, uploadBytes: 0, knownUploadAttempts: 1 },
      { downloadBytes: 4 },
      { cancelledDownloads: 1 },
    ]);
  }
);

test(
  "default reader handles pooled Node Buffer chunks without transfer errors",
  { timeout: 2000 },
  async () => {
    const deltas: Array<Record<string, number>> = [];
    const pooled = Buffer.from("pooled-chunk-payload");
    const upstream = new Response(
      new ReadableStream<Uint8Array>(
        {
          start(c) {
            c.enqueue(pooled);
            c.close();
          },
        },
        { highWaterMark: 0 }
      )
    );
    const result = await meterPayloadAttempt(
      async () => upstream,
      "fixture",
      {},
      (d) => deltas.push(d)
    );
    assert.equal(await result.text(), "pooled-chunk-payload");
    assert.deepEqual(deltas, [
      { attempts: 1, uploadBytes: 0, knownUploadAttempts: 1 },
      { downloadBytes: pooled.byteLength },
      { completedDownloads: 1 },
    ]);
  }
);

test(
  "metered response.clone() preserves url, redirected, type, BYOB support, and single counting",
  { timeout: 2000 },
  async () => {
    const deltas: Array<Record<string, number>> = [];
    const upstream = new Response("cloned-body-data", {
      status: 200,
      headers: { "x-fixture": "clone" },
    });
    Object.defineProperty(upstream, "url", { value: "https://fixture.invalid/final" });
    Object.defineProperty(upstream, "redirected", { value: true });
    Object.defineProperty(upstream, "type", { value: "basic" });

    const metered = await meterPayloadAttempt(
      async () => upstream,
      "fixture",
      { body: "up" },
      (d) => deltas.push(d)
    );
    const clone1 = metered.clone();
    const clone2 = clone1.clone();

    for (const r of [metered, clone1, clone2]) {
      assert.equal(r.url, "https://fixture.invalid/final");
      assert.equal(r.redirected, true);
      assert.equal(r.type, "basic");
      assert.equal(r.headers.get("x-fixture"), "clone");
    }

    const byobReader = clone1.body!.getReader({ mode: "byob" });
    const byobChunks: number[] = [];
    while (true) {
      const { value, done } = await byobReader.read(new Uint8Array(6));
      if (done) break;
      byobChunks.push(...value);
    }

    assert.equal(await metered.text(), "cloned-body-data");
    assert.equal(new TextDecoder().decode(new Uint8Array(byobChunks)), "cloned-body-data");
    assert.equal(await clone2.text(), "cloned-body-data");

    const downloadTotal = deltas.reduce((sum, d) => sum + (d.downloadBytes ?? 0), 0);
    assert.equal(downloadTotal, 16, "teed clones must not double-count download bytes");
    assert.equal(
      deltas.filter((d) => d.completedDownloads === 1).length,
      1,
      "completedDownloads must fire once across cloned branches"
    );
  }
);

test(
  "inactive recorder returns the original upstream response completely unwrapped",
  { timeout: 1000 },
  async () => {
    const upstream = new Response("raw-unwrapped", { status: 200 });
    const result = await meterPayloadAttempt(
      async () => upstream,
      "fixture",
      { body: "abc" },
      null
    );
    assert.equal(result, upstream);
    assert.equal(result.body, upstream.body);
    assert.equal(await result.text(), "raw-unwrapped");
  }
);
