/**
 * Proxied `public-only` deadlines and cancellation (Codex round 9), against LOCAL fixtures only:
 *
 *  - the `?family=` proxy-host pre-check shares the request deadline and the caller's signal;
 *  - when one DoH query (A or AAAA) fails, its sibling request and any body it is still
 *    streaming are aborted at once, across retries, with or without `lookupWithDeadline`;
 *  - retry backoff ends as soon as the caller aborts;
 *  - an IP-literal HTTPS proxy gets no TLS SNI, while its certificate is still verified (and a
 *    named HTTPS proxy keeps SNI + certificate verification).
 *
 * Certificates chain to an ephemeral OpenSSL CA installed with `tls.setDefaultCACertificates`;
 * verification is never disabled. `*.fixture.test` names never reach real DNS: the proxy-host
 * lookup is a stub and every proxied destination is tunnelled to 127.0.0.1.
 */
import test, { after, afterEach, before } from "node:test";
import assert from "node:assert/strict";
import dns from "node:dns";
import type http from "node:http";
import net from "node:net";
import tls from "node:tls";
import {
  buildDnsResponse,
  clearProxyEnv,
  createLeafSet,
  PROXY_ENV_NAMES,
  snapshotEnv,
  startConnectProxy,
  startHttpsFixture,
  type ConnectFixture,
  type HttpsFixture,
} from "./_helpers/proxyDnsFixtures.ts";
import type { DnsLookup } from "../../src/shared/network/dnsPinnedFetch.ts";

const { SafeOutboundFetchError, safeOutboundFetch } =
  await import("../../src/shared/network/safeOutboundFetch.ts");
const { LookupAbortedError, LookupTimedOutError, lookupWithDeadline } =
  await import("../../src/shared/network/dnsPinnedFetch.ts");
const { assertProxyFamilySupported, createProxiedDohLookup, parseActiveProxyUrl } =
  await import("../../src/shared/network/safeOutboundProxyPolicy.ts");
const { __clearFamilyCheckCacheForTest } =
  await import("../../open-sse/utils/proxyFamilyResolve.ts");
const { clearDispatcherCache, createProxyDispatcher } =
  await import("../../open-sse/utils/proxyDispatcher.ts");

type SafeError = InstanceType<typeof SafeOutboundFetchError>;
type Answer = { address: string; family: number };

const PUBLIC_V4 = "93.184.216.34";
const DNS_MESSAGE = "application/dns-message";
const RETRY_3 = { attempts: 3, backoffMs: [0], methods: ["GET"] };

const ORIGINAL_DEFAULT_CAS = tls.getCACertificates("default");
const originalFetch = globalThis.fetch;
const originalDnsLookup = dns.promises.lookup;
const restoreEnv = snapshotEnv(PROXY_ENV_NAMES);

const pki = createLeafSet({
  origin: ["origin.fixture.test", "doh.fixture.test"],
  ipProxy: ["IP:127.0.0.1"],
  ipWrong: ["IP:192.0.2.99"],
  hostProxy: ["localhost"],
  hostWrong: ["other.fixture.test"],
});
// Valid name, but issued by a CA that is never installed.
const untrusted = createLeafSet({ ipProxy: ["IP:127.0.0.1"] });

let origin: HttpsFixture;
let connect: ConnectFixture;
let tlsProxies: Record<"ipOk" | "ipWrong" | "ipUntrusted" | "hostOk" | "hostWrong", ConnectFixture>;
const unhandled: unknown[] = [];
const onUnhandled = (reason: unknown) => unhandled.push(reason);
let pendingProxyLookups: Array<Promise<unknown>> = [];

before(async () => {
  tls.setDefaultCACertificates([pki.caPem]);
  clearProxyEnv();
  process.on("unhandledRejection", onUnhandled);
  origin = await startHttpsFixture(pki.leaves.origin);
  connect = await startConnectProxy();
  tlsProxies = {
    ipOk: await startConnectProxy({ tls: pki.leaves.ipProxy }),
    ipWrong: await startConnectProxy({ tls: pki.leaves.ipWrong }),
    ipUntrusted: await startConnectProxy({ tls: untrusted.leaves.ipProxy }),
    hostOk: await startConnectProxy({ tls: pki.leaves.hostProxy }),
    hostWrong: await startConnectProxy({ tls: pki.leaves.hostWrong }),
  };
  // Warm the public-only proxy path so the 15ms-budget case measures the lookup, not imports.
  const warm = new AbortController();
  warm.abort();
  await safeOutboundFetch("https://origin.fixture.test/warm", {
    guard: "public-only",
    proxyConfig: { type: "socks5", host: "warm-proxy.fixture.test", port: 1080, family: "ipv4" },
    remoteDnsLookup: async () => [{ address: PUBLIC_V4, family: 4 }],
    signal: warm.signal,
    timeoutMs: 5000,
  }).catch(() => {});
});

afterEach(async () => {
  // Let abandoned proxy-host lookups finish before their stub and cache are torn down.
  await Promise.all(pendingProxyLookups);
  pendingProxyLookups = [];
  dns.promises.lookup = originalDnsLookup;
  __clearFamilyCheckCacheForTest();
  clearProxyEnv();
  globalThis.fetch = originalFetch;
  clearDispatcherCache();
  origin.requests.length = 0;
  origin.dohQueries.length = 0;
  origin.dohRecords = {};
  origin.dohResponder = null;
  for (const proxy of [connect, ...Object.values(tlsProxies)]) proxy.records.length = 0;
});

after(async () => {
  clearDispatcherCache();
  await Promise.all([origin, connect, ...Object.values(tlsProxies)].map((f) => f.close()));
  process.off("unhandledRejection", onUnhandled);
  tls.setDefaultCACertificates(ORIGINAL_DEFAULT_CAS);
  restoreEnv();
});

function assertSafeError(error: unknown, code: string): asserts error is SafeError {
  assert.ok(error instanceof SafeOutboundFetchError, `expected SafeOutboundFetchError: ${error}`);
  assert.equal((error as SafeError).code, code, (error as Error).message);
}

const causeOf = (error: unknown) => (error as Error & { cause?: unknown }).cause;

/** Poll until `check()` holds or `limitMs` passes; returns the final verdict. */
async function waitFor(check: () => boolean, limitMs = 1000): Promise<boolean> {
  const until = Date.now() + limitMs;
  while (!check() && Date.now() < until) await new Promise((r) => setTimeout(r, 5));
  return check();
}

/** Stub the local proxy-host resolver (node:dns promises.lookup) with a slow fixed answer. */
function stubProxyHostLookup(delayMs: number, answers: Answer[]) {
  const state = { calls: 0 };
  const lookup = (): Promise<Answer[]> => {
    state.calls += 1;
    const pending = new Promise<Answer[]>((resolve) => setTimeout(() => resolve(answers), delayMs));
    pendingProxyLookups.push(pending);
    return pending;
  };
  dns.promises.lookup = lookup as unknown as typeof dns.promises.lookup;
  return state;
}

/** remoteDnsLookup + global fetch spies: neither may run when the pre-check stops the request. */
function downstreamSpies() {
  const state = { remote: 0, fetches: 0 };
  globalThis.fetch = (async () => {
    state.fetches += 1;
    throw new Error("no dispatch expected");
  }) as typeof globalThis.fetch;
  const remoteDnsLookup: DnsLookup = async () => {
    state.remote += 1;
    return [{ address: PUBLIC_V4, family: 4 }];
  };
  return { state, remoteDnsLookup };
}

const slowProxy = (host: string, family: "ipv4" | "ipv6" = "ipv4") => ({
  type: "socks5",
  host,
  port: 1080,
  family,
});

// ── P2-1: proxy-host family pre-check is bounded ──────────────────────────────────────────

test("P2-1: a slow proxy family lookup is bounded by the shared timeoutMs", async () => {
  // IPv6-only answer: the abandoned lookup ends in a (late) family-mismatch rejection.
  const lookup = stubProxyHostLookup(200, [{ address: "2001:db8::7", family: 6 }]);
  const spies = downstreamSpies();
  const startedAt = Date.now();
  await assert.rejects(
    safeOutboundFetch("https://origin.fixture.test/models", {
      guard: "public-only",
      proxyConfig: slowProxy("slow-proxy.fixture.test"),
      remoteDnsLookup: spies.remoteDnsLookup,
      timeoutMs: 15,
      retry: RETRY_3,
    }),
    (error) => {
      assertSafeError(error, "TIMEOUT");
      assert.equal(error.timeoutMs, 15);
      assert.equal(error.attempts, 1);
      assert.ok(causeOf(error) instanceof LookupTimedOutError, String(causeOf(error)));
      return true;
    }
  );
  assert.ok(Date.now() - startedAt < 120, `took ${Date.now() - startedAt}ms`);
  assert.equal(lookup.calls, 1);
  assert.deepEqual(spies.state, { remote: 0, fetches: 0 });
  await Promise.all(pendingProxyLookups);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(unhandled, []);
});

test("P2-1: a pre-aborted caller signal never starts the proxy family lookup", async () => {
  const lookup = stubProxyHostLookup(200, [{ address: "198.51.100.7", family: 4 }]);
  const spies = downstreamSpies();
  const controller = new AbortController();
  controller.abort(new Error("caller-pre-abort"));
  const startedAt = Date.now();
  await assert.rejects(
    safeOutboundFetch("https://origin.fixture.test/models", {
      guard: "public-only",
      proxyConfig: slowProxy("pre-abort-proxy.fixture.test"),
      remoteDnsLookup: spies.remoteDnsLookup,
      signal: controller.signal,
      timeoutMs: 5000,
      retry: RETRY_3,
    }),
    (error) => {
      assertSafeError(error, "TIMEOUT");
      assert.equal(error.isRetryable, false);
      assert.equal(error.attempts, 1);
      const cause = causeOf(error);
      assert.ok(cause instanceof LookupAbortedError, String(cause));
      assert.equal((causeOf(cause) as Error).message, "caller-pre-abort");
      return true;
    }
  );
  assert.ok(Date.now() - startedAt < 50, `took ${Date.now() - startedAt}ms`);
  assert.equal(lookup.calls, 0);
  assert.deepEqual(spies.state, { remote: 0, fetches: 0 });
});

test("P2-1: a caller abort mid proxy family lookup ends the request promptly", async () => {
  const lookup = stubProxyHostLookup(200, [{ address: "198.51.100.7", family: 4 }]);
  const spies = downstreamSpies();
  const controller = new AbortController();
  const abortTimer = setTimeout(() => controller.abort(new Error("caller-mid-abort")), 20);
  const startedAt = Date.now();
  try {
    await assert.rejects(
      safeOutboundFetch("https://origin.fixture.test/models", {
        guard: "public-only",
        proxyConfig: slowProxy("mid-abort-proxy.fixture.test"),
        remoteDnsLookup: spies.remoteDnsLookup,
        signal: controller.signal,
        timeoutMs: 5000,
        retry: RETRY_3,
      }),
      (error) => {
        assertSafeError(error, "TIMEOUT");
        assert.equal(error.isRetryable, false);
        assert.equal(error.attempts, 1);
        assert.ok(causeOf(error) instanceof LookupAbortedError, String(causeOf(error)));
        return true;
      }
    );
  } finally {
    clearTimeout(abortTimer);
  }
  assert.ok(Date.now() - startedAt < 120, `took ${Date.now() - startedAt}ms`);
  assert.equal(lookup.calls, 1);
  assert.deepEqual(spies.state, { remote: 0, fetches: 0 });
});

test("P2-1: a spent budget skips the lookup; a real family mismatch still fails closed", async () => {
  const lookup = stubProxyHostLookup(1, [{ address: "198.51.100.7", family: 4 }]);
  const proxy = parseActiveProxyUrl("socks5://budget-proxy.fixture.test:1080?family=ipv4");
  await assert.rejects(assertProxyFamilySupported(proxy, { timeoutMs: 0 }), LookupTimedOutError);
  const aborted = new AbortController();
  aborted.abort();
  await assert.rejects(
    assertProxyFamilySupported(proxy, { timeoutMs: 1000, signal: aborted.signal }),
    LookupAbortedError
  );
  assert.equal(lookup.calls, 0);

  // The host only has IPv4 while IPv6 is required: NETWORK_ERROR, credentials redacted.
  const spies = downstreamSpies();
  await assert.rejects(
    safeOutboundFetch("https://origin.fixture.test/models", {
      guard: "public-only",
      proxyConfig: {
        ...slowProxy("v4only-proxy.fixture.test", "ipv6"),
        username: "alice",
        password: "s3cr3t-pass",
      },
      remoteDnsLookup: spies.remoteDnsLookup,
      timeoutMs: 5000,
      retry: RETRY_3,
    }),
    (error) => {
      assertSafeError(error, "NETWORK_ERROR");
      assert.equal(error.isRetryable, false);
      assert.equal(error.attempts, 1);
      assert.ok(error.message.startsWith("Proxy pre-check failed:"), error.message);
      assert.match(error.message, /no IPv6/);
      const text = `${error.message} ${String(causeOf(error))}`;
      assert.ok(!text.includes("s3cr3t-pass") && !text.includes("alice:"), text);
      return true;
    }
  );
  assert.equal(lookup.calls, 1);
  assert.deepEqual(spies.state, { remote: 0, fetches: 0 });
});

// ── P2-2: sibling A/AAAA cancellation ──────────────────────────────────────────────────────

test("P2-2: lookupWithDeadline aborts the lookup signal before it rejects, not on success", async () => {
  let captured: AbortSignal | undefined;
  let siblingAborted = false;
  const failingLookup: DnsLookup = (_host, options) => {
    captured = options?.signal;
    const failing = new Promise<Answer[]>((_resolve, reject) => {
      setTimeout(() => reject(Object.assign(new Error("SERVFAIL"), { code: "ESERVFAIL" })), 15);
    });
    const pending = new Promise<Answer[]>((resolve) => {
      options?.signal?.addEventListener("abort", () => {
        siblingAborted = true;
        resolve([]);
      });
    });
    return Promise.all([failing, pending]).then((parts) => parts.flat());
  };
  let abortedAtRejection: boolean | undefined;
  await lookupWithDeadline("sibling.fixture.test", failingLookup, 5000, undefined).then(
    () => assert.fail("expected the lookup to reject"),
    (error: Error & { code?: string }) => {
      abortedAtRejection = captured?.aborted;
      assert.equal(error.code, "ESERVFAIL");
    }
  );
  assert.equal(abortedAtRejection, true);
  assert.equal(siblingAborted, true);

  // Deadline: the lookup signal is aborted by the time LookupTimedOutError is observed.
  let timedOutSignal: AbortSignal | undefined;
  const hanging: DnsLookup = (_host, options) => {
    timedOutSignal = options?.signal;
    return new Promise((resolve) => options?.signal?.addEventListener("abort", () => resolve([])));
  };
  await lookupWithDeadline("hang.fixture.test", hanging, 10, undefined).then(
    () => assert.fail("expected a timeout"),
    (error: unknown) => {
      assert.ok(error instanceof LookupTimedOutError);
      assert.equal(timedOutSignal?.aborted, true);
    }
  );

  let okSignal: AbortSignal | undefined;
  const okLookup: DnsLookup = async (_host, options) => {
    okSignal = options?.signal;
    return [{ address: PUBLIC_V4, family: 4 }];
  };
  const answers = await lookupWithDeadline("ok.fixture.test", okLookup, 5000, undefined);
  assert.deepEqual(answers, [{ address: PUBLIC_V4, family: 4 }]);
  await new Promise((r) => setImmediate(r));
  assert.equal(okSignal?.aborted, false);
});

const dohUrl = () => `https://doh.fixture.test:${origin.port}/dns-query`;
const connectDestinations = (fixture: ConnectFixture) =>
  fixture.records.filter((record) => !record.authority.startsWith("doh.fixture.test"));

/**
 * DoH where A fails (HTTP 500 or SERVFAIL) only once its AAAA sibling is in flight, and AAAA
 * stalls: before its headers, or after the headers and one body byte. `recover` answers every
 * later query normally. Tracks AAAA responses the server saw closed before they were ended.
 */
function stallingDoh(a: "http500" | "servfail", aaaa: "headers" | "body", recover = false) {
  const state = { a: 0, aaaa: 0, aaaaAborted: 0, open: new Set<http.ServerResponse>() };
  let healthy = false;
  origin.dohResponder = (query, qtype, res) => {
    if (healthy) {
      res
        .writeHead(200, { "content-type": DNS_MESSAGE })
        .end(buildDnsResponse(query, "ok", origin.dohRecords));
      return;
    }
    if (qtype === 28) {
      state.aaaa += 1;
      state.open.add(res);
      res.on("close", () => {
        state.open.delete(res);
        if (!res.writableEnded) state.aaaaAborted += 1;
      });
      if (aaaa === "body")
        res.writeHead(200, { "content-type": DNS_MESSAGE }).write(query.subarray(0, 1));
      return;
    }
    const nth = (state.a += 1);
    void waitFor(() => state.aaaa >= nth).then(async () => {
      await new Promise((r) => setTimeout(r, 30));
      if (a === "http500") res.writeHead(500, { "content-type": "text/plain" }).end("boom");
      else
        res
          .writeHead(200, { "content-type": DNS_MESSAGE })
          .end(buildDnsResponse(query, "servfail", {}));
      if (recover) healthy = true;
    });
  };
  return state;
}

test("P2-2: an A failure (HTTP 500) cancels the stalled AAAA DoH request", async () => {
  process.env.OMNIROUTE_PUBLIC_ONLY_REMOTE_DNS_URL = dohUrl();
  origin.dohRecords = { "origin.fixture.test": { A: [PUBLIC_V4] } };
  const doh = stallingDoh("http500", "headers");
  const startedAt = Date.now();
  await assert.rejects(
    safeOutboundFetch(`https://origin.fixture.test:${origin.port}/models`, {
      guard: "public-only",
      proxyConfig: connect.url,
      timeoutMs: 5000,
      retry: RETRY_3,
    }),
    (error) => {
      assertSafeError(error, "NETWORK_ERROR");
      assert.match(error.message, /HTTP 500/);
      return true;
    }
  );
  assert.ok(Date.now() - startedAt < 1500, `took ${Date.now() - startedAt}ms`);
  assert.ok(await waitFor(() => doh.aaaaAborted === 1 && doh.open.size === 0), JSON.stringify(doh));

  // Called directly, without lookupWithDeadline: the per-call controller still cancels AAAA.
  const lookup = createProxiedDohLookup(new URL(dohUrl()), connect.url);
  await assert.rejects(lookup("origin.fixture.test"), (error: Error & { code?: string }) => {
    assert.equal(error.code, "EDOHHTTP");
    return true;
  });
  assert.ok(await waitFor(() => doh.aaaaAborted === 2 && doh.open.size === 0), JSON.stringify(doh));
  assert.equal(doh.aaaa, 2);
  assert.deepEqual(connectDestinations(connect), []);
  assert.equal(origin.requests.length, 0);
});

test("P2-2: SERVFAIL cancels a stalled streaming AAAA body; the retry then succeeds", async () => {
  process.env.OMNIROUTE_PUBLIC_ONLY_REMOTE_DNS_URL = dohUrl();
  origin.dohRecords = { "origin.fixture.test": { A: [PUBLIC_V4] } };
  const doh = stallingDoh("servfail", "body", true);
  const response = await safeOutboundFetch(`https://origin.fixture.test:${origin.port}/retry`, {
    guard: "public-only",
    proxyConfig: connect.url,
    timeoutMs: 5000,
    retry: RETRY_3,
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, path: "/retry" });
  assert.ok(await waitFor(() => doh.aaaaAborted === 1 && doh.open.size === 0), JSON.stringify(doh));
  assert.equal(origin.dohQueries.length, 4);
  assert.deepEqual(
    connectDestinations(connect).map((record) => record.authority),
    [`${PUBLIC_V4}:${origin.port}`]
  );
  assert.equal(origin.requests[0].servername, "origin.fixture.test");
});

test("P2-2: every retry's stalled AAAA body is cancelled within the shared deadline", async () => {
  process.env.OMNIROUTE_PUBLIC_ONLY_REMOTE_DNS_URL = dohUrl();
  const doh = stallingDoh("servfail", "body");
  const startedAt = Date.now();
  await assert.rejects(
    safeOutboundFetch(`https://origin.fixture.test:${origin.port}/models`, {
      guard: "public-only",
      proxyConfig: connect.url,
      timeoutMs: 3000,
      retry: { attempts: 4, backoffMs: [0], methods: ["GET"] },
    }),
    (error) => {
      assertSafeError(error, "NETWORK_ERROR");
      assert.match(error.message, /SERVFAIL/);
      assert.equal(error.attempts, 4);
      return true;
    }
  );
  assert.ok(Date.now() - startedAt < 3000, `took ${Date.now() - startedAt}ms`);
  assert.ok(await waitFor(() => doh.aaaaAborted === 4 && doh.open.size === 0), JSON.stringify(doh));
  assert.equal(doh.aaaa, 4);
  assert.deepEqual(connectDestinations(connect), []);
  assert.equal(origin.requests.length, 0);
});

// ── P3-1a: abort-aware retry backoff ───────────────────────────────────────────────────────

function abortAt(ms: number) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("caller-abort")), ms);
  return { signal: controller.signal, clear: () => clearTimeout(timer) };
}

test("P3-1a: a caller abort during backoff after a network error ends the request", async () => {
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    throw new TypeError("fetch failed");
  }) as typeof globalThis.fetch;
  const abort = abortAt(30);
  const startedAt = Date.now();
  try {
    await assert.rejects(
      safeOutboundFetch("https://api.fixture.test/models", {
        signal: abort.signal,
        timeoutMs: 5000,
        retry: { attempts: 3, backoffMs: [500], methods: ["GET"] },
      }),
      (error) => {
        assertSafeError(error, "TIMEOUT");
        assert.equal(error.isRetryable, false);
        assert.equal(error.attempts, 1);
        return true;
      }
    );
  } finally {
    abort.clear();
  }
  assert.ok(Date.now() - startedAt < 250, `took ${Date.now() - startedAt}ms`);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(calls, 1);
});

test("P3-1a: a caller abort during backoff after a retryable status ends the request", async () => {
  let calls = 0;
  let bodyCancelled = false;
  globalThis.fetch = (async () => {
    calls += 1;
    const body = new ReadableStream<Uint8Array>({
      start: (controller) => controller.enqueue(new TextEncoder().encode("busy")),
      cancel: () => {
        bodyCancelled = true;
      },
    });
    return new Response(body, { status: 503 });
  }) as typeof globalThis.fetch;
  const abort = abortAt(30);
  const startedAt = Date.now();
  try {
    await assert.rejects(
      safeOutboundFetch("https://api.fixture.test/models", {
        signal: abort.signal,
        timeoutMs: 5000,
        retry: { attempts: 3, backoffMs: [500], methods: ["GET"], statusCodes: [503] },
      }),
      (error) => {
        assertSafeError(error, "TIMEOUT");
        assert.equal(error.isRetryable, false);
        assert.equal(error.attempts, 1);
        return true;
      }
    );
  } finally {
    abort.clear();
  }
  assert.ok(Date.now() - startedAt < 250, `took ${Date.now() - startedAt}ms`);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(calls, 1);
  assert.equal(bodyCancelled, true);

  // Control: without an abort a short backoff still retries.
  calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    return new Response(calls === 1 ? "busy" : "ok", { status: calls === 1 ? 503 : 200 });
  }) as typeof globalThis.fetch;
  const response = await safeOutboundFetch("https://api.fixture.test/models", {
    timeoutMs: 5000,
    retry: { attempts: 3, backoffMs: [15], methods: ["GET"], statusCodes: [503] },
  });
  assert.equal(response.status, 200);
  assert.equal(await response.text(), "ok");
  assert.equal(calls, 2);
});

// ── P3-1b: HTTPS proxy SNI and certificate verification ────────────────────────────────────

async function viaHttpsProxy(proxyUrl: string, path: string) {
  return safeOutboundFetch(`https://origin.fixture.test:${origin.port}${path}`, {
    guard: "public-only",
    proxyConfig: proxyUrl,
    remoteDnsLookup: async () => [{ address: PUBLIC_V4, family: 4 }],
    timeoutMs: 5000,
    retry: false,
  });
}

async function assertProxyTlsRefused(proxy: ConnectFixture, proxyUrl: string, reason: RegExp) {
  await assert.rejects(viaHttpsProxy(proxyUrl, "/refused"), (error) => {
    assertSafeError(error, "NETWORK_ERROR");
    assert.match(`${error.message} ${String(causeOf(error))}`, reason);
    return true;
  });
  assert.deepEqual(proxy.records, []);
  assert.equal(origin.requests.length, 0);
}

test("P3-1b: IP-literal HTTPS proxy: no SNI, IP-SAN verified, pinned CONNECT", async () => {
  const proxy = tlsProxies.ipOk;
  const response = await viaHttpsProxy(`https://127.0.0.1:${proxy.port}`, "/ip-proxy");
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, path: "/ip-proxy" });
  assert.equal(proxy.records.length, 1);
  assert.ok(!proxy.records[0].servername, `unexpected SNI ${proxy.records[0].servername}`);
  assert.equal(proxy.records[0].authority, `${PUBLIC_V4}:${origin.port}`);
  assert.equal(origin.requests[0].host, `origin.fixture.test:${origin.port}`);
  assert.equal(origin.requests[0].servername, "origin.fixture.test");
});

test("P3-1b: IP-literal HTTPS proxy with a wrong IP SAN or an untrusted CA fails closed", async () => {
  await assertProxyTlsRefused(
    tlsProxies.ipWrong,
    `https://127.0.0.1:${tlsProxies.ipWrong.port}`,
    /altnames|IP: 127\.0\.0\.1 is not in the cert/
  );
  await assertProxyTlsRefused(
    tlsProxies.ipUntrusted,
    `https://127.0.0.1:${tlsProxies.ipUntrusted.port}`,
    /certificate|verify/i
  );
});

test("P3-1b: named HTTPS proxy keeps SNI; a wrong DNS SAN fails closed", async () => {
  const proxy = tlsProxies.hostOk;
  const response = await viaHttpsProxy(`https://localhost:${proxy.port}`, "/named-proxy");
  assert.equal(response.status, 200);
  await response.text();
  assert.equal(proxy.records.length, 1);
  assert.equal(proxy.records[0].servername, "localhost");
  assert.equal(proxy.records[0].authority, `${PUBLIC_V4}:${origin.port}`);
  assert.equal(origin.requests[0].servername, "origin.fixture.test");

  origin.requests.length = 0;
  await assertProxyTlsRefused(
    tlsProxies.hostWrong,
    `https://localhost:${tlsProxies.hostWrong.port}`,
    /altnames/
  );
});

// ── Codex R16 [P2-2]: a cancelled DoH lookup closes every proxy socket it opened ─────────────

/**
 * Loopback proxy that accepts and never completes the hop: it stalls on the TLS handshake, the
 * CONNECT request (after TLS with `tls`), or the SOCKS5 greeting/request. `onData` may answer
 * (e.g. a SOCKS5 greeting). Tracks every accepted TCP socket until it closes.
 */
async function startStallProxy(
  options: {
    tls?: { key: string; cert: string };
    onData?: (socket: net.Socket, readers: net.Socket[]) => void;
  } = {}
) {
  const state = { accepts: 0, readers: [] as net.Socket[], open: new Set<net.Socket>() };
  const onSocket = (socket: net.Socket) => {
    socket.on("error", () => {});
    socket.on("data", () => {
      if (!state.readers.includes(socket)) state.readers.push(socket);
      options.onData?.(socket, state.readers);
    });
  };
  const server = options.tls ? tls.createServer(options.tls, onSocket) : net.createServer(onSocket);
  if (options.tls) server.on("tlsClientError", () => {});
  server.on("connection", (socket: net.Socket) => {
    state.accepts += 1;
    state.open.add(socket);
    socket.on("error", () => {});
    socket.on("close", () => state.open.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as net.AddressInfo).port;
  const close = () => {
    for (const socket of state.open) socket.destroy();
    return new Promise<void>((resolve) => server.close(() => resolve()));
  };
  return { state, port, close };
}

/** SOCKS5 proxy that accepts the greeting (no auth) and then stalls on the CONNECT request. */
const greetedSocks = new WeakSet<net.Socket>();
const socksGreetThenStall = (socket: net.Socket) => {
  if (greetedSocks.has(socket)) return;
  greetedSocks.add(socket);
  socket.write(Buffer.from([5, 0]));
};

async function assertAllProxySocketsClosed(state: { open: Set<net.Socket> }, label: string) {
  const closed = await waitFor(() => state.open.size === 0, 500);
  assert.ok(closed, `${label}: ${state.open.size} proxy socket(s) still open`);
}

test("R16 P2-2: a caller abort closes the in-flight DoH proxy sockets (HTTP, HTTPS, SOCKS5)", async () => {
  const cases: Array<[string, string, Parameters<typeof startStallProxy>[0]]> = [
    ["HTTP CONNECT stall", "http", {}],
    ["HTTPS proxy TLS stall", "https", {}],
    ["HTTPS CONNECT stall", "https", { tls: pki.leaves.ipProxy }],
    ["SOCKS5 greeting stall", "socks5", {}],
    ["SOCKS5 request stall", "socks5", { onData: socksGreetThenStall }],
  ];
  for (const [label, scheme, options] of cases) {
    const proxy = await startStallProxy(options);
    try {
      const lookup = createProxiedDohLookup(
        new URL(dohUrl()),
        `${scheme}://127.0.0.1:${proxy.port}`
      );
      const controller = new AbortController();
      const pending = lookup("origin.fixture.test", { signal: controller.signal }).then(
        () => assert.fail(`${label}: expected the lookup to abort`),
        (error: Error) => error
      );
      // Both the A and the AAAA query reached the proxy and are stalled there.
      assert.ok(await waitFor(() => proxy.state.readers.length >= 2, 3000), label);
      const startedAt = Date.now();
      controller.abort(new Error("caller-abort"));
      const error = await pending;
      assert.equal(error.name, "AbortError", `${label}: ${error.message}`);
      assert.ok(Date.now() - startedAt < 200, `${label}: took ${Date.now() - startedAt}ms`);
      assert.equal(proxy.state.accepts, 2, label);
      await assertAllProxySocketsClosed(proxy.state, label);
    } finally {
      await proxy.close();
    }
  }
  assert.equal(origin.dohQueries.length, 0);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(unhandled, []);
});

test("R16 P2-2: a lookupWithDeadline timeout closes the stalled DoH CONNECT sockets", async () => {
  const proxy = await startStallProxy();
  try {
    const lookup = createProxiedDohLookup(new URL(dohUrl()), `http://127.0.0.1:${proxy.port}`);
    await assert.rejects(
      lookupWithDeadline("origin.fixture.test", lookup, 80, undefined),
      LookupTimedOutError
    );
    assert.ok(proxy.state.accepts >= 1, "the DoH queries reached the proxy");
    await assertAllProxySocketsClosed(proxy.state, "deadline");
  } finally {
    await proxy.close();
  }
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(unhandled, []);
});

test("R16 P2-2: a refused sibling CONNECT closes the other, stalled DoH CONNECT at once", async () => {
  // Once both CONNECTs arrived, the first is refused (HTTP 502) while the second stalls.
  const proxy = await startStallProxy({
    onData: (_socket, readers) => {
      if (readers.length === 2 && !readers[0].writableEnded) {
        readers[0].end("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n");
      }
    },
  });
  try {
    const lookup = createProxiedDohLookup(new URL(dohUrl()), `http://127.0.0.1:${proxy.port}`);
    const startedAt = Date.now();
    const error = await lookup("origin.fixture.test").then(
      () => assert.fail("expected the lookup to fail"),
      (rejection: Error & { code?: string }) => rejection
    );
    assert.ok(Date.now() - startedAt < 1000, `took ${Date.now() - startedAt}ms`);
    assert.equal(proxy.state.accepts, 2);
    await assertAllProxySocketsClosed(proxy.state, "sibling");
    assert.equal(error.code, "PROXY_CONNECT_REFUSED", error.message);
  } finally {
    await proxy.close();
  }
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(unhandled, []);
});

test("R16 P2-2: an aborted DoH lookup never touches the shared cached proxy dispatcher", async () => {
  const cached = createProxyDispatcher(connect.url);
  origin.dohMode = "stall";
  try {
    const lookup = createProxiedDohLookup(new URL(dohUrl()), connect.url);
    const controller = new AbortController();
    const pending = lookup("origin.fixture.test", { signal: controller.signal }).then(
      () => assert.fail("expected the lookup to abort"),
      (error: Error) => error
    );
    assert.ok(await waitFor(() => origin.dohQueries.length >= 2, 3000), "DoH queries stalled");
    controller.abort();
    assert.equal((await pending).name, "AbortError");
  } finally {
    origin.dohMode = "ok";
  }
  assert.equal(createProxyDispatcher(connect.url), cached, "the cache entry is unchanged");
  const response = await cached.request({
    origin: `https://origin.fixture.test:${origin.port}`,
    path: "/shared-cache",
    method: "GET",
  });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(await response.body.json(), { ok: true, path: "/shared-cache" });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(unhandled, []);
});
