import test from "node:test";
import assert from "node:assert/strict";
import type { AsyncLocalStorage } from "node:async_hooks";

// #16455 (Slim): Slim keeps the single patchedFetch instead of upstream's transport split, so
// these drive the real proxyFetch routing/retry/TLS code with only the raw sends faked. The
// ambient proxy context is entered directly (no runWithProxyContext probe or network I/O).
process.env.OMNIROUTE_RETRY_BACKOFF_MS = "0";
const PROXY_ENV = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY"];
const PROXY_ENV_KEYS = [...PROXY_ENV, "all_proxy", "NO_PROXY", "no_proxy"];
const savedEnv = Object.fromEntries(PROXY_ENV_KEYS.map((key) => [key, process.env[key]]));
for (const key of PROXY_ENV_KEYS) delete process.env[key];

const { proxyFetch, runWithTlsTracking, setTlsClientForTest } =
  await import("../../open-sse/utils/proxyFetch.ts");
const patchState = (globalThis as Record<symbol, unknown>)[
  Symbol.for("omniroute.proxyFetch.state")
] as { proxyContext: AsyncLocalStorage<unknown> };

test.after(() => {
  setTlsClientForTest(null);
  for (const key of PROXY_ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

type Delta = Record<string, number>;
function recorder() {
  const records: Array<{ route: unknown; delta: Delta }> = [];
  return {
    records,
    deltas: () => records.map(({ delta }) => delta),
    recordTraffic: (route: unknown, delta: Delta) => records.push({ route, delta }),
  };
}
const OK_DELTAS = [
  { attempts: 1, uploadBytes: 2, knownUploadAttempts: 1 },
  { downloadBytes: 2 },
  { completedDownloads: 1 },
];

test("resolved direct sends are metered under the direct route", { timeout: 2000 }, async () => {
  const sink = recorder();
  const response = await proxyFetch(
    "https://upstream.invalid/v1",
    { method: "POST", body: "é" },
    { undiciFetch: async () => new Response("ok"), recordTraffic: sink.recordTraffic }
  );
  assert.equal(await response.text(), "ok");
  assert.ok(sink.records.every(({ route }) => route === null));
  assert.deepEqual(sink.deltas(), OK_DELTAS);
});

test(
  "context proxy retries count independently, while response cancel counts only consumed prefix",
  { timeout: 2000 },
  async () => {
    const proxy = {
      proxyId: "fixture-proxy",
      type: "http",
      host: "fixture.invalid",
      port: 8080,
      username: "fixture-user",
      password: "fixture-pass",
    };
    const sink = recorder();
    let sends = 0;
    let cancelled = false;
    const response = await patchState.proxyContext.run(proxy, () =>
      proxyFetch(
        "https://upstream.invalid",
        { method: "POST", body: "é🙂" },
        {
          undiciFetch: async () => {
            sends++;
            if (sends === 1) throw new TypeError("fetch failed");
            return new Response(
              new ReadableStream<Uint8Array>(
                {
                  pull(c) {
                    c.enqueue(new Uint8Array([1, 2, 3]));
                  },
                  cancel() {
                    cancelled = true;
                  },
                },
                { highWaterMark: 0 }
              ),
              { status: 503 }
            );
          },
          nativeFetch: async () => assert.fail("must not fall back to native"),
          recordTraffic: sink.recordTraffic,
        }
      )
    );
    assert.equal(sends, 2);
    assert.equal(response.status, 503);
    const reader = response.body!.getReader();
    assert.equal((await reader.read()).value!.byteLength, 3);
    await reader.cancel();
    assert.equal(cancelled, true);
    assert.ok(sink.records.every(({ route }) => route === proxy));
    assert.deepEqual(sink.deltas(), [
      { attempts: 1, uploadBytes: 6, knownUploadAttempts: 1 },
      { failedAttempts: 1 },
      { attempts: 1, uploadBytes: 6, knownUploadAttempts: 1 },
      { downloadBytes: 3 },
      { cancelledDownloads: 1 },
    ]);
  }
);

test("local direct traffic never inherits a stale proxy context", { timeout: 2000 }, async () => {
  const sink = recorder();
  const stale = { proxyId: "stale", type: "http", host: "fixture.invalid", port: 8080 };
  const response = await patchState.proxyContext.run(stale, () =>
    proxyFetch(
      "http://127.0.0.1/fixture",
      {},
      { undiciFetch: async () => new Response("ok"), recordTraffic: sink.recordTraffic }
    )
  );
  assert.equal(await response.text(), "ok");
  assert.ok(sink.records.length > 0);
  assert.ok(sink.records.every(({ route }) => route === null));
});

test("an explicit dispatcher stays unattributed", { timeout: 2000 }, async () => {
  const sink = recorder();
  const proxy = { proxyId: "ambient", type: "http", host: "fixture.invalid", port: 8080 };
  const response = await patchState.proxyContext.run(proxy, () =>
    proxyFetch(
      "https://upstream.invalid",
      { method: "POST", body: "é", dispatcher: {} } as RequestInit,
      { undiciFetch: async () => new Response("ok"), recordTraffic: sink.recordTraffic }
    )
  );
  assert.equal(await response.text(), "ok");
  assert.ok(sink.records.every(({ route }) => route === undefined));
  assert.deepEqual(sink.deltas(), OK_DELTAS);
});

test("relay sends are attributed to the relay config", { timeout: 2000 }, async () => {
  const sink = recorder();
  const relay = { type: "vercel", host: "fixture.invalid", relayAuth: "synthetic-test-only" };
  const response = await patchState.proxyContext.run(relay, () =>
    proxyFetch(
      "https://upstream.invalid/v1",
      { method: "POST", body: "é" },
      { undiciFetch: async () => new Response("ok"), recordTraffic: sink.recordTraffic }
    )
  );
  assert.equal(await response.text(), "ok");
  assert.ok(sink.records.every(({ route }) => route === relay));
  assert.deepEqual(sink.deltas(), OK_DELTAS);
});

test("environment proxy sends are attributed to the proxy URL", { timeout: 2000 }, async () => {
  process.env.HTTPS_PROXY = "http://fixture.invalid:8080";
  try {
    const sink = recorder();
    let sends = 0;
    await assert.rejects(
      proxyFetch(
        "https://upstream.invalid/v1",
        { method: "POST", body: "é" },
        {
          undiciFetch: async () => {
            sends++;
            throw new TypeError("fetch failed");
          },
          recordTraffic: sink.recordTraffic,
        }
      )
    );
    assert.equal(sends, 2);
    assert.ok(sink.records.every(({ route }) => route === "http://fixture.invalid:8080"));
    assert.deepEqual(sink.deltas(), [
      { attempts: 1, uploadBytes: 2, knownUploadAttempts: 1 },
      { failedAttempts: 1 },
      { attempts: 1, uploadBytes: 2, knownUploadAttempts: 1 },
      { failedAttempts: 1 },
    ]);
  } finally {
    delete process.env.HTTPS_PROXY;
  }
});

test(
  "TLS watchdog prefetch is not charged until downstream consumption and retains response identity",
  { timeout: 2000 },
  async () => {
    const original = process.env.ENABLE_TLS_FINGERPRINT;
    process.env.ENABLE_TLS_FINGERPRINT = "true";
    const sink = recorder();
    let prefetched = 0;
    const source = new Response(
      new ReadableStream<Uint8Array>(
        {
          pull(c) {
            prefetched++;
            if (prefetched <= 3) c.enqueue(new Uint8Array([1, 2]));
            else c.close();
          },
        },
        { highWaterMark: 0 }
      )
    );
    Object.defineProperty(source, "url", { value: "https://fixture.invalid/final" });
    Object.defineProperty(source, "redirected", { value: true });
    setTlsClientForTest({
      available: true,
      fetch: async (_url, options) => {
        assert.equal(options?.proxy, null);
        assert.equal(options?.sessionScope, "fixture-session");
        return source;
      },
    });
    try {
      const { result: response, tlsFingerprintUsed } = await runWithTlsTracking(
        { provider: "maxai", sessionScope: "fixture-session" },
        () =>
          proxyFetch(
            "https://fixture.invalid",
            { body: "é" },
            {
              undiciFetch: async () => assert.fail("TLS send owns this request"),
              recordTraffic: sink.recordTraffic,
            }
          )
      );
      assert.equal(tlsFingerprintUsed, true);
      assert.ok(prefetched >= 1);
      assert.deepEqual(sink.deltas(), [{ attempts: 1, uploadBytes: 2, knownUploadAttempts: 1 }]);
      assert.ok(sink.records.every(({ route }) => route === null));
      assert.equal(response.url, source.url);
      assert.equal(response.redirected, true);
      const reader = response.body!.getReader();
      assert.equal((await reader.read()).value!.byteLength, 2);
      await reader.cancel();
      assert.deepEqual(sink.deltas(), [
        { attempts: 1, uploadBytes: 2, knownUploadAttempts: 1 },
        { downloadBytes: 2 },
        { cancelledDownloads: 1 },
      ]);
    } finally {
      setTlsClientForTest(null);
      if (original === undefined) delete process.env.ENABLE_TLS_FINGERPRINT;
      else process.env.ENABLE_TLS_FINGERPRINT = original;
    }
  }
);

test(
  "proxyFetch returns the original response unwrapped when no database recorder is active",
  { timeout: 2000 },
  async () => {
    const scope = globalThis as { __omnirouteDb?: unknown };
    const savedDb = scope.__omnirouteDb;
    delete scope.__omnirouteDb;
    try {
      const upstream = new Response("unwrapped-pass-through", {
        status: 200,
        headers: { "x-raw": "1" },
      });
      Object.defineProperty(upstream, "url", { value: "https://upstream.invalid/raw" });
      const response = await proxyFetch(
        "https://upstream.invalid/raw",
        { method: "GET" },
        { undiciFetch: async () => upstream }
      );
      assert.equal(response, upstream);
      assert.equal(response.body, upstream.body);
      assert.equal(await response.text(), "unwrapped-pass-through");
    } finally {
      if (savedDb !== undefined) scope.__omnirouteDb = savedDb;
    }
  }
);

test(
  "automatic fallback via proxyFetch preserves registry proxyId from candidate object and falls back to URL for bare strings",
  { timeout: 2000 },
  async () => {
    const savedFlag = process.env.PROXY_AUTO_SELECT_ENABLED;
    process.env.PROXY_AUTO_SELECT_ENABLED = "true";
    try {
      // 1. Registry candidate object carries proxyId into recordTraffic
      const regSink = recorder();
      let calls = 0;
      const regRes = await proxyFetch(
        "https://upstream.invalid/v1/chat",
        { method: "POST", body: "hi" },
        {
          undiciFetch: async () => {
            calls++;
            if (calls <= 2) {
              const err = new Error("fetch failed: ECONNREFUSED") as Error & { code?: string };
              err.code = "ECONNREFUSED";
              throw err;
            }
            return new Response("ok-reg");
          },
          findWorkingProxy: async () => ({
            url: "http://proxy.invalid:8080",
            proxyId: "reg-auto-1",
          }),
          recordTraffic: regSink.recordTraffic,
        }
      );
      assert.equal(await regRes.text(), "ok-reg");
      const fallbackRecords = regSink.records.filter(({ route }) => route !== null);
      assert.ok(fallbackRecords.length >= 3);
      assert.ok(
        fallbackRecords.every(
          ({ route }) =>
            typeof route === "object" &&
            route !== null &&
            (route as { proxyId?: string }).proxyId === "reg-auto-1"
        )
      );

      // 2. Non-registry / bare string fallback preserves URL string attribution
      const legacySink = recorder();
      let calls2 = 0;
      const legacyRes = await proxyFetch(
        "https://upstream.invalid/v1/chat",
        { method: "POST", body: "hi" },
        {
          undiciFetch: async () => {
            calls2++;
            if (calls2 <= 2) {
              const err = new Error("fetch failed: ECONNREFUSED") as Error & { code?: string };
              err.code = "ECONNREFUSED";
              throw err;
            }
            return new Response("ok-legacy");
          },
          findWorkingProxy: async () => "http://legacy-proxy.invalid:8080",
          recordTraffic: legacySink.recordTraffic,
        }
      );
      assert.equal(await legacyRes.text(), "ok-legacy");
      const legacyRecords = legacySink.records.filter(({ route }) => route !== null);
      assert.ok(legacyRecords.length >= 3);
      assert.ok(legacyRecords.every(({ route }) => route === "http://legacy-proxy.invalid:8080"));
    } finally {
      if (savedFlag === undefined) delete process.env.PROXY_AUTO_SELECT_ENABLED;
      else process.env.PROXY_AUTO_SELECT_ENABLED = savedFlag;
    }
  }
);
