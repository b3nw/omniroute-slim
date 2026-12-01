/**
 * Codex round 10, against LOCAL fixtures only:
 *
 *  - P1-1: direct `public-only` DNS pinning stays on after `runWithCapture()` wraps the runtime
 *    fetch, in every wrapper order, and an unrecognized wrapper in production can never turn it
 *    off; provider request capture still sees the pinned request.
 *  - P2-1: the `?family=` proxy-host check is bounded by the request deadline and the caller's
 *    signal on every proxied path (trusted proxy, IP-literal destination, non-public-only guards,
 *    and `runWithProxyContext` itself).
 *  - P2-2: an IP-literal HTTPS proxy works with the real DoH resolver (no TLS SNI, certificate
 *    still verified), and a named HTTPS proxy keeps SNI + DNS-SAN verification.
 *
 * The "public" IP 93.184.216.34 never leaves the host: a socket hook records it and redirects the
 * connection to a loopback sink. Certificates chain to an ephemeral OpenSSL CA installed with
 * `tls.setDefaultCACertificates`; verification is never disabled.
 */
import test, { after, afterEach, before } from "node:test";
import assert from "node:assert/strict";
import dns from "node:dns";
import http from "node:http";
import net from "node:net";
import tls from "node:tls";
import {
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
import type {
  Capture,
  ProviderRequestPrepared,
} from "../../open-sse/utils/providerRequestLogging.ts";

const { SafeOutboundFetchError, safeOutboundFetch } =
  await import("../../src/shared/network/safeOutboundFetch.ts");
const { isRuntimeGlobalFetch, runWithProxyContext } =
  await import("../../open-sse/utils/proxyFetch.ts");
const { runWithCapture } = await import("../../open-sse/utils/providerRequestLogging.ts");
const { __clearFamilyCheckCacheForTest } =
  await import("../../open-sse/utils/proxyFamilyResolve.ts");
const { clearDispatcherCache } = await import("../../open-sse/utils/proxyDispatcher.ts");
const { __setProxyHealthTcpCheckForTesting } = await import("../../src/lib/proxyHealth.ts");

type SafeError = InstanceType<typeof SafeOutboundFetchError>;
type Answer = { address: string; family: number };
type LookupCallback = (
  err: NodeJS.ErrnoException | null,
  address: string | dns.LookupAddress[],
  family?: number
) => void;

const PUBLIC_V4 = "93.184.216.34";
const REBIND_HOST = "rebind.fixture.test";
const RETRY_3 = { attempts: 3, backoffMs: [0], methods: ["GET"] };
const CHAT_BODY = JSON.stringify({
  model: "gpt-test",
  messages: [{ role: "user", content: "hi" }],
});

const ORIGINAL_DEFAULT_CAS = tls.getCACertificates("default");
const runtimeFetch = globalThis.fetch;
const originalDnsLookup = dns.lookup;
const originalPromisesLookup = dns.promises.lookup;
const originalSocketConnect = net.Socket.prototype.connect;
const originalNodeEnv = process.env.NODE_ENV;
const restoreEnv = snapshotEnv(PROXY_ENV_NAMES);

const pki = createLeafSet({
  origin: ["origin.fixture.test", "doh.fixture.test"],
  ipProxy: ["IP:127.0.0.1"],
  ipWrong: ["IP:198.51.100.99"],
  hostProxy: ["localhost"],
  hostWrong: ["wrong.fixture.test"],
  ip6Proxy: ["IP:::1"],
  ip6Wrong: ["IP:2001:db8::99"],
});
// Valid IP SANs, but issued by a CA that is never installed.
const untrusted = createLeafSet({ ipProxy: ["IP:127.0.0.1"], ip6Proxy: ["IP:::1"] });

// ── Shared fixture state ───────────────────────────────────────────────────────────────────

const state = {
  secretHits: 0,
  rebindLookups: 0,
  pinnedConnects: [] as string[],
  sinkRequests: [] as Array<{ method: string; host?: string; url: string; body: string }>,
  plainRequests: [] as Array<{ url: string; body: string }>,
};
let secretPort = 0;
/** Loopback address the "public" IP is redirected to; null when 127.0.0.2 cannot be bound. */
let sinkHost: string | null = null;
let plainPort = 0;
const httpServers: http.Server[] = [];
let origin: HttpsFixture;
let v4Proxies: Record<"ok" | "wrong" | "untrusted" | "named" | "namedWrong", ConnectFixture>;
let v6Proxies: Record<"ok" | "wrong" | "untrusted", ConnectFixture> | null = null;
let v6SkipReason = "";
const unhandled: unknown[] = [];
const onUnhandled = (reason: unknown) => unhandled.push(reason);
let pendingProxyLookups: Array<Promise<unknown>> = [];
const health = { probes: 0 };

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });
}

function listenHttp(handler: http.RequestListener, host: string, port = 0): Promise<number> {
  const server = http.createServer(handler);
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      httpServers.push(server);
      resolve((server.address() as net.AddressInfo).port);
    });
  });
}

/** Records every connect that would reach PUBLIC_V4 and sends it to the loopback sink instead. */
function redirectPublicIp(this: net.Socket, ...args: unknown[]): net.Socket {
  const first = args[0];
  const opts = (Array.isArray(first) ? first[0] : first) as
    { host?: string; port?: number; lookup?: net.LookupFunction } | undefined;
  if (opts && typeof opts === "object") {
    if (opts.host === PUBLIC_V4) {
      state.pinnedConnects.push(PUBLIC_V4);
      opts.host = sinkHost ?? "127.0.0.1";
      if (!sinkHost) opts.port = 1;
    } else if (typeof opts.lookup === "function") {
      const inner = opts.lookup;
      opts.lookup = ((hostname: string, lookupOptions: dns.LookupOptions, cb: LookupCallback) =>
        inner(hostname, lookupOptions, (err, address, family) => {
          const list: dns.LookupAddress[] = Array.isArray(address)
            ? address
            : [{ address, family: family ?? 4 }];
          if (err || !list.some((entry) => entry.address === PUBLIC_V4)) {
            return cb(err, address, family);
          }
          state.pinnedConnects.push(PUBLIC_V4);
          if (!sinkHost) {
            return cb(
              Object.assign(new Error("test: public IP not reachable"), { code: "ECONNREFUSED" }),
              "",
              0
            );
          }
          const sink = sinkHost;
          if (!Array.isArray(address)) return cb(null, sink, 4);
          cb(
            null,
            list.map((entry) =>
              entry.address === PUBLIC_V4 ? { address: sink, family: 4 } : entry
            )
          );
        })) as net.LookupFunction;
    }
  }
  return Reflect.apply(originalSocketConnect, this, args) as net.Socket;
}

/** Local resolver that rebinds REBIND_HOST to loopback (where the "metadata" secret lives). */
function rebindingLookup(hostname: string, ...rest: unknown[]) {
  if (hostname !== REBIND_HOST) return Reflect.apply(originalDnsLookup, dns, [hostname, ...rest]);
  state.rebindLookups += 1;
  const callback = rest[rest.length - 1] as LookupCallback;
  const all = (rest[0] as { all?: boolean } | undefined)?.all === true;
  process.nextTick(() =>
    all ? callback(null, [{ address: "127.0.0.1", family: 4 }]) : callback(null, "127.0.0.1", 4)
  );
}

before(async () => {
  tls.setDefaultCACertificates([pki.caPem]);
  clearProxyEnv();
  process.on("unhandledRejection", onUnhandled);
  __setProxyHealthTcpCheckForTesting(async () => {
    health.probes += 1;
    return true;
  });
  secretPort = await listenHttp((req, res) => {
    state.secretHits += 1;
    req.resume();
    res.writeHead(200, { "content-type": "text/plain" }).end("INTERNAL_METADATA_SECRET");
  }, "127.0.0.1");
  try {
    await listenHttp(
      async (req, res) => {
        const body = await readBody(req);
        state.sinkRequests.push({
          method: req.method ?? "",
          host: req.headers.host,
          url: req.url ?? "",
          body,
        });
        res.writeHead(200, { "content-type": "text/plain", "x-sink": "public-origin" });
        res.end("PUBLIC_ORIGIN_OK");
      },
      "127.0.0.2",
      secretPort
    );
    sinkHost = "127.0.0.2";
  } catch (error) {
    console.warn(
      `[round10] 127.0.0.2 sink unavailable (${String(error)}); pinned connects fail fast`
    );
  }
  plainPort = await listenHttp(async (req, res) => {
    state.plainRequests.push({ url: req.url ?? "", body: await readBody(req) });
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ plain: true }));
  }, "127.0.0.1");
  net.Socket.prototype.connect = redirectPublicIp as typeof net.Socket.prototype.connect;
  dns.lookup = rebindingLookup as unknown as typeof dns.lookup;

  origin = await startHttpsFixture(pki.leaves.origin);
  v4Proxies = {
    ok: await startConnectProxy({ tls: pki.leaves.ipProxy }),
    wrong: await startConnectProxy({ tls: pki.leaves.ipWrong }),
    untrusted: await startConnectProxy({ tls: untrusted.leaves.ipProxy }),
    named: await startConnectProxy({ tls: pki.leaves.hostProxy }),
    namedWrong: await startConnectProxy({ tls: pki.leaves.hostWrong }),
  };
  try {
    const ok = await startConnectProxy({ tls: pki.leaves.ip6Proxy, host: "::1" });
    v6Proxies = {
      ok,
      wrong: await startConnectProxy({ tls: pki.leaves.ip6Wrong, host: "::1" }),
      untrusted: await startConnectProxy({ tls: untrusted.leaves.ip6Proxy, host: "::1" }),
    };
  } catch (error) {
    v6SkipReason = `IPv6 loopback ::1 cannot be bound here: ${String(error)}`;
  }
  // Warm the proxied paths so the 15ms budgets measure the lookup, not module loading.
  const warm = new AbortController();
  warm.abort();
  await safeOutboundFetch("https://origin.fixture.test/warm", {
    guard: "block-metadata",
    proxyConfig: { type: "http", host: "warm-proxy.fixture.test", port: 8080, family: "ipv4" },
    signal: warm.signal,
  }).catch(() => {});
});

afterEach(async () => {
  // Let abandoned proxy-host lookups finish before their stub and cache are torn down.
  await Promise.all(pendingProxyLookups);
  pendingProxyLookups = [];
  dns.promises.lookup = originalPromisesLookup;
  dns.lookup = rebindingLookup as unknown as typeof dns.lookup;
  __clearFamilyCheckCacheForTest();
  clearProxyEnv();
  if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = originalNodeEnv;
  globalThis.fetch = runtimeFetch;
  clearDispatcherCache();
  Object.assign(state, {
    secretHits: 0,
    rebindLookups: 0,
    pinnedConnects: [],
    sinkRequests: [],
    plainRequests: [],
  });
  health.probes = 0;
  origin.requests.length = 0;
  origin.dohQueries.length = 0;
  origin.dohRecords = {};
  origin.routes.clear();
  for (const proxy of [...Object.values(v4Proxies), ...Object.values(v6Proxies ?? {})]) {
    proxy.records.length = 0;
  }
});

after(async () => {
  clearDispatcherCache();
  net.Socket.prototype.connect = originalSocketConnect;
  dns.lookup = originalDnsLookup;
  __setProxyHealthTcpCheckForTesting(null);
  const fixtures = [origin, ...Object.values(v4Proxies), ...Object.values(v6Proxies ?? {})];
  await Promise.all(fixtures.map((fixture) => fixture.close()));
  await Promise.all(
    httpServers.map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        })
    )
  );
  process.off("unhandledRejection", onUnhandled);
  tls.setDefaultCACertificates(ORIGINAL_DEFAULT_CAS);
  restoreEnv();
  assert.deepEqual(unhandled, []);
});

function assertSafeError(error: unknown, code: string): asserts error is SafeError {
  assert.ok(error instanceof SafeOutboundFetchError, `expected SafeOutboundFetchError: ${error}`);
  assert.equal((error as SafeError).code, code, (error as Error).message);
}

const causeOf = (error: unknown) => (error as Error & { cause?: unknown }).cause;
const publicAnswer: DnsLookup = async () => [{ address: PUBLIC_V4, family: 4 }];

function newCapture() {
  const requests: ProviderRequestPrepared[] = [];
  const capture: Capture = {
    capture: (request) => {
      requests.push(request);
    },
    body: (fallback) => requests.at(-1)?.body ?? fallback,
    latest: () => requests.at(-1) ?? null,
  };
  return { capture, requests };
}

const rebindUrl = (path: string) => `http://${REBIND_HOST}:${secretPort}${path}`;

function rebindFetch(path: string, extra: Parameters<typeof safeOutboundFetch>[1] = {}) {
  return safeOutboundFetch(rebindUrl(path), {
    guard: "public-only",
    dnsLookup: publicAnswer,
    timeoutMs: 5000,
    retry: false,
    ...extra,
  });
}

/** The request connected to the pinned public IP only: no rebinding lookup, no secret hit. */
async function expectPinned(request: Promise<Response>, path: string) {
  if (sinkHost) {
    const response = await request;
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("x-sink"), "public-origin");
    assert.equal(await response.text(), "PUBLIC_ORIGIN_OK");
    assert.equal(state.sinkRequests.at(-1)?.host, `${REBIND_HOST}:${secretPort}`);
    assert.equal(state.sinkRequests.at(-1)?.url, path);
  } else {
    await assert.rejects(request, (error) => {
      assertSafeError(error, "NETWORK_ERROR");
      return true;
    });
  }
  assert.ok(state.pinnedConnects.includes(PUBLIC_V4), JSON.stringify(state.pinnedConnects));
  assert.equal(state.rebindLookups, 0, "connect-time lookup of the rebinding name");
  assert.equal(state.secretHits, 0, "the loopback metadata secret was reached");
}

// ── P1-1: direct public-only pinning under runWithCapture and fetch wrappers ──────────────────

test("P1-1: after runWithCapture() the runtime fetch is still pinned (no DNS rebinding)", async () => {
  assert.equal(isRuntimeGlobalFetch(globalThis.fetch), true);
  await runWithCapture(newCapture().capture, async () => {});
  assert.notEqual(globalThis.fetch, runtimeFetch, "runWithCapture wraps globalThis.fetch");
  assert.equal(isRuntimeGlobalFetch(globalThis.fetch), true);
  await expectPinned(rebindFetch("/v1/models"), "/v1/models");
  // Same again with the request itself inside the capture scope.
  state.pinnedConnects = [];
  await runWithCapture(newCapture().capture, () =>
    expectPinned(rebindFetch("/v1/models?again=1"), "/v1/models?again=1")
  );
});

test("P1-1: private and metadata destinations stay blocked after runWithCapture()", async () => {
  await runWithCapture(newCapture().capture, async () => {});
  const blocked = async (url: string, dnsLookup?: DnsLookup) =>
    assert.rejects(
      safeOutboundFetch(url, { guard: "public-only", dnsLookup, timeoutMs: 5000 }),
      (error) => {
        assertSafeError(error, "URL_GUARD_BLOCKED");
        return true;
      }
    );
  await blocked("http://169.254.169.254/latest/meta-data");
  await blocked(`http://127.0.0.1:${secretPort}/latest/meta-data`);
  await blocked(rebindUrl("/latest/meta-data"), async () => [
    { address: "169.254.169.254", family: 4 },
  ]);
  await blocked(rebindUrl("/latest/meta-data"), async () => [{ address: "127.0.0.1", family: 4 }]);
  assert.equal(state.secretHits, 0);
  assert.equal(state.rebindLookups, 0);
  assert.deepEqual(state.pinnedConnects, []);
});

function nextPatched(inner: typeof fetch): typeof fetch {
  const wrapper = ((input: Parameters<typeof fetch>[0], init?: RequestInit) =>
    inner(input, init)) as typeof fetch;
  return Object.assign(wrapper, { __nextPatched: true });
}

test("P1-1: every runtime wrapper order stays pinned; re-wrapping never recurses", async () => {
  const orders: Array<[string, () => Promise<void>]> = [
    ["proxyFetch -> runWithCapture", () => runWithCapture(newCapture().capture, async () => {})],
    [
      "proxyFetch -> __nextPatched -> runWithCapture",
      async () => {
        globalThis.fetch = nextPatched(globalThis.fetch);
        await runWithCapture(newCapture().capture, async () => {});
      },
    ],
    [
      "proxyFetch -> runWithCapture -> __nextPatched",
      async () => {
        await runWithCapture(newCapture().capture, async () => {});
        globalThis.fetch = nextPatched(globalThis.fetch);
      },
    ],
  ];
  for (const [index, [label, install]] of orders.entries()) {
    globalThis.fetch = runtimeFetch;
    state.pinnedConnects = [];
    await install();
    assert.equal(isRuntimeGlobalFetch(globalThis.fetch), true, label);
    await expectPinned(rebindFetch(`/order/${index}`), `/order/${index}`);
  }

  // Repeated runWithCapture over a re-layered chain: W2 -> nextPatched -> W1 -> proxyFetch.
  globalThis.fetch = runtimeFetch;
  await runWithCapture(newCapture().capture, async () => {});
  globalThis.fetch = nextPatched(globalThis.fetch);
  const { capture, requests } = newCapture();
  await runWithCapture(capture, async () => {
    assert.equal(isRuntimeGlobalFetch(globalThis.fetch), true);
    const response = await fetch(`http://127.0.0.1:${plainPort}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: CHAT_BODY,
    });
    assert.deepEqual(await response.json(), { plain: true });
  });
  assert.equal(state.plainRequests.length, 1, "each wrapper calls its own inner fetch once");
  assert.equal(requests.length, 1);
  state.pinnedConnects = [];
  await expectPinned(rebindFetch("/order/relayered"), "/order/relayered");
});

test("P1-1: an unrecognized fetch wrapper in production can never disable pinning", async () => {
  await runWithCapture(newCapture().capture, async () => {});
  const prev = globalThis.fetch;
  let wrapperCalls = 0;
  globalThis.fetch = ((input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    wrapperCalls += 1;
    return prev(input, init);
  }) as typeof fetch;
  assert.equal(isRuntimeGlobalFetch(globalThis.fetch), false);
  process.env.NODE_ENV = "production";
  try {
    await expectPinned(rebindFetch("/apm-wrapped"), "/apm-wrapped");
    await runWithCapture(newCapture().capture, () =>
      expectPinned(rebindFetch("/apm-wrapped-captured"), "/apm-wrapped-captured")
    );
  } finally {
    process.env.NODE_ENV = originalNodeEnv;
    if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
  }
  assert.equal(wrapperCalls, 0, "the pinned transport never goes through globalThis.fetch");
});

test("P1-1: provider request capture still records a pinned public-only request", async () => {
  const { capture, requests } = newCapture();
  await runWithCapture(capture, () =>
    expectPinned(
      rebindFetch("/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: CHAT_BODY,
      }),
      "/v1/chat/completions"
    )
  );
  assert.equal(requests.length, 1);
  assert.equal(capture.latest?.()?.url, rebindUrl("/v1/chat/completions"));
  assert.equal(capture.latest?.()?.headers["content-type"], "application/json");
  assert.deepEqual(capture.body(null), JSON.parse(CHAT_BODY));
  if (sinkHost) {
    assert.equal(state.sinkRequests.at(-1)?.method, "POST");
    assert.equal(state.sinkRequests.at(-1)?.body, CHAT_BODY);
  }
});

test("P1-1: test-runner fetch mocks and normal captured flows are preserved", async () => {
  let mockCalls = 0;
  const mockFetch = (async () => {
    mockCalls += 1;
    return new Response("MOCK_OK", { status: 200, headers: { "x-mock": "1" } });
  }) as typeof fetch;
  assert.notEqual(process.env.NODE_ENV, "production");

  globalThis.fetch = mockFetch;
  const direct = await rebindFetch("/mocked");
  assert.equal(await direct.text(), "MOCK_OK");
  assert.equal(mockCalls, 1);

  const { capture, requests } = newCapture();
  const captured = await runWithCapture(capture, () =>
    rebindFetch("/v1/chat/completions", { method: "POST", body: CHAT_BODY })
  );
  assert.equal(captured.headers.get("x-mock"), "1");
  assert.equal(await captured.text(), "MOCK_OK");
  assert.equal(mockCalls, 2);
  assert.equal(requests.length, 1);
  assert.deepEqual(state.pinnedConnects, []);

  // A non-public-only request inside runWithCapture goes through the runtime fetch as before.
  globalThis.fetch = runtimeFetch;
  const normal = newCapture();
  const response = await runWithCapture(normal.capture, () =>
    safeOutboundFetch(`http://127.0.0.1:${plainPort}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: CHAT_BODY,
      guard: "none",
      timeoutMs: 5000,
    })
  );
  assert.deepEqual(await response.json(), { plain: true });
  assert.equal(normal.requests.length, 1);
  assert.deepEqual(state.plainRequests, [{ url: "/v1/chat/completions", body: CHAT_BODY }]);
  assert.equal(state.secretHits, 0);
});

// ── P2-1: bounded proxy `?family=` pre-check on every proxied path ──────────────────────────

let hostCounter = 0;
const uniqueHost = (label: string) => `${label}-${(hostCounter += 1)}.fixture.test`;

/** Stub the local proxy-host resolver (node:dns promises.lookup) with a slow fixed answer. */
function stubProxyHostLookup(delayMs: number, answers: Answer[]) {
  const lookup = { calls: 0 };
  dns.promises.lookup = ((): Promise<Answer[]> => {
    lookup.calls += 1;
    const pending = new Promise<Answer[]>((resolve) => setTimeout(() => resolve(answers), delayMs));
    pendingProxyLookups.push(pending);
    return pending;
  }) as unknown as typeof dns.promises.lookup;
  return lookup;
}

/** Counts downstream dispatches through the (patched) global fetch. */
function dispatchSpy() {
  const spy = { fetches: 0 };
  globalThis.fetch = (async () => {
    spy.fetches += 1;
    throw new Error("no dispatch expected");
  }) as typeof fetch;
  return spy;
}

type BoundMode = "timeout" | "pre-abort" | "mid-abort";
type Bounds = { timeoutMs: number; signal?: AbortSignal; retry: typeof RETRY_3 };

async function assertBoundedPreCheck(mode: BoundMode, run: (bounds: Bounds) => Promise<unknown>) {
  const lookup = stubProxyHostLookup(200, [{ address: "198.51.100.7", family: 4 }]);
  const spy = dispatchSpy();
  const controller = new AbortController();
  if (mode === "pre-abort") controller.abort(new Error("caller-pre-abort"));
  const timer =
    mode === "mid-abort"
      ? setTimeout(() => controller.abort(new Error("caller-mid-abort")), 20)
      : undefined;
  const startedAt = Date.now();
  try {
    await assert.rejects(
      run({
        timeoutMs: mode === "timeout" ? 15 : 5000,
        signal: mode === "timeout" ? undefined : controller.signal,
        retry: RETRY_3,
      }),
      (error) => {
        assertSafeError(error, "TIMEOUT");
        assert.equal(error.attempts, 1);
        if (mode === "timeout") assert.equal(error.timeoutMs, 15);
        else assert.equal(error.isRetryable, false);
        return true;
      }
    );
  } finally {
    clearTimeout(timer);
  }
  const elapsed = Date.now() - startedAt;
  assert.ok(elapsed < (mode === "pre-abort" ? 50 : 120), `${mode} took ${elapsed}ms`);
  assert.equal(lookup.calls, mode === "pre-abort" ? 0 : 1, `${mode} lookups`);
  assert.equal(spy.fetches, 0, `${mode} dispatches`);
  assert.equal(health.probes, 0, `${mode} reachability probes`);
  await Promise.all(pendingProxyLookups);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(unhandled, []);
}

const MODES: BoundMode[] = ["timeout", "pre-abort", "mid-abort"];
const familyProxy = (host: string) => ({ type: "http", host, port: 8080, family: "ipv4" });

test("P2-1: trusted public-egress proxy — the family pre-check is bounded", async () => {
  for (const mode of MODES) {
    const host = uniqueHost("trusted");
    process.env.OMNIROUTE_TRUSTED_PUBLIC_EGRESS_PROXIES = `http://${host}:8080`;
    await assertBoundedPreCheck(mode, (bounds) =>
      safeOutboundFetch("https://api.fixture.test/models", {
        guard: "public-only",
        proxyConfig: familyProxy(host),
        ...bounds,
      })
    );
  }
});

test("P2-1: public IP-literal destination through a hostname proxy — bounded", async () => {
  for (const mode of MODES) {
    await assertBoundedPreCheck(mode, (bounds) =>
      safeOutboundFetch(`https://${PUBLIC_V4}/models`, {
        guard: "public-only",
        proxyConfig: familyProxy(uniqueHost("literal-dest")),
        ...bounds,
      })
    );
  }
  assert.deepEqual(state.pinnedConnects, []);
});

test("P2-1: block-metadata and none guards with a ?family= proxy — bounded", async () => {
  for (const guard of ["block-metadata", "none"] as const) {
    for (const mode of MODES) {
      await assertBoundedPreCheck(mode, (bounds) =>
        safeOutboundFetch("https://api.fixture.test/models", {
          guard,
          proxyConfig: familyProxy(uniqueHost(guard)),
          ...bounds,
        })
      );
    }
  }
});

test("P2-1: runWithProxyContext honours the caller's signal and deadline", async () => {
  const run = (host: string, opts: { signal?: AbortSignal; timeoutMs?: number }) => {
    const calls = { fn: 0 };
    const promise = runWithProxyContext(
      familyProxy(host),
      async () => {
        calls.fn += 1;
        return "dispatched";
      },
      opts
    );
    return { calls, promise };
  };
  const expectCode = (code: string, name?: string) => (error: unknown) => {
    assert.equal((error as { code?: string }).code, code);
    if (name) assert.equal((error as Error).name, name);
    return true;
  };

  let lookup = stubProxyHostLookup(200, [{ address: "198.51.100.7", family: 4 }]);
  const pre = new AbortController();
  pre.abort(new Error("caller-pre-abort"));
  const preRun = run(uniqueHost("rwpc"), { signal: pre.signal });
  await assert.rejects(preRun.promise, (error) => {
    expectCode("PROXY_FAMILY_ABORTED", "AbortError")(error);
    assert.equal((causeOf(error) as Error).message, "caller-pre-abort");
    return true;
  });
  const spent = run(uniqueHost("rwpc"), { timeoutMs: 0 });
  await assert.rejects(spent.promise, expectCode("PROXY_FAMILY_TIMEOUT"));
  assert.equal(lookup.calls, 0);
  assert.equal(health.probes, 0);
  assert.equal(preRun.calls.fn + spent.calls.fn, 0);

  let startedAt = Date.now();
  const slow = run(uniqueHost("rwpc"), { timeoutMs: 15 });
  await assert.rejects(slow.promise, expectCode("PROXY_FAMILY_TIMEOUT"));
  assert.ok(Date.now() - startedAt < 120, `timeout took ${Date.now() - startedAt}ms`);

  const mid = new AbortController();
  const timer = setTimeout(() => mid.abort(new Error("caller-mid-abort")), 20);
  startedAt = Date.now();
  const midRun = run(uniqueHost("rwpc"), { signal: mid.signal, timeoutMs: 5000 });
  await assert
    .rejects(midRun.promise, expectCode("PROXY_FAMILY_ABORTED", "AbortError"))
    .finally(() => clearTimeout(timer));
  assert.ok(Date.now() - startedAt < 120, `abort took ${Date.now() - startedAt}ms`);
  assert.equal(slow.calls.fn + midRun.calls.fn, 0);
  assert.equal(lookup.calls, 2);

  // Control: a live budget with a positive answer still dispatches.
  lookup = stubProxyHostLookup(1, [{ address: "198.51.100.7", family: 4 }]);
  const ok = run(uniqueHost("rwpc"), { timeoutMs: 5000 });
  assert.equal(await ok.promise, "dispatched");
  assert.equal(ok.calls.fn, 1);
  await Promise.all(pendingProxyLookups);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(unhandled, []);
});

test("P2-1: a genuine family mismatch is a redacted NETWORK_ERROR on every path", async () => {
  const lookup = stubProxyHostLookup(1, [{ address: "2001:db8::7", family: 6 }]);
  const spy = dispatchSpy();
  const secretUrl = (host: string) => `socks5://alice:s3cr3t-pass-xyz@${host}:1080?family=ipv4`;
  const objectConfig = (host: string) => ({
    ...familyProxy(host),
    username: "alice",
    password: "s3cr3t-pass-xyz",
  });
  const trustedHost = uniqueHost("mismatch");
  process.env.OMNIROUTE_TRUSTED_PUBLIC_EGRESS_PROXIES = `socks5://${trustedHost}:1080`;
  const cases: Array<[string, () => Promise<Response>]> = [
    [
      "trusted",
      () =>
        safeOutboundFetch("https://api.fixture.test/models", {
          guard: "public-only",
          proxyConfig: secretUrl(trustedHost),
        }),
    ],
    [
      "ip-literal destination",
      () =>
        safeOutboundFetch(`https://${PUBLIC_V4}/models`, {
          guard: "public-only",
          proxyConfig: objectConfig(uniqueHost("mismatch")),
        }),
    ],
    [
      "block-metadata",
      () =>
        safeOutboundFetch("https://api.fixture.test/models", {
          guard: "block-metadata",
          proxyConfig: secretUrl(uniqueHost("mismatch")),
        }),
    ],
    [
      "none",
      () =>
        safeOutboundFetch("https://api.fixture.test/models", {
          proxyConfig: objectConfig(uniqueHost("mismatch")),
        }),
    ],
  ];
  for (const [label, run] of cases) {
    await assert.rejects(run(), (error) => {
      assertSafeError(error, "NETWORK_ERROR");
      assert.equal(error.isRetryable, false, label);
      assert.ok(error.message.startsWith("Proxy pre-check failed:"), error.message);
      assert.match(error.message, /no IPv4/);
      const text = `${error.message} ${String(causeOf(error))}`;
      assert.ok(!text.includes("alice") && !text.includes("s3cr3t-pass-xyz"), `${label}: ${text}`);
      return true;
    });
  }
  assert.equal(lookup.calls, cases.length);
  assert.equal(spy.fetches, 0);
  assert.equal(health.probes, 0);
});

// ── P2-2: real DoH through IP-literal and named HTTPS proxies ──────────────────────────────

const dohUrl = () => `https://doh.fixture.test:${origin.port}/dns-query`;
const destinations = (proxy: ConnectFixture) =>
  proxy.records.filter((record) => !record.authority.startsWith("doh.fixture.test"));

function realDohFetch(
  proxyUrl: string,
  path: string,
  extra: Parameters<typeof safeOutboundFetch>[1] = {}
) {
  process.env.OMNIROUTE_PUBLIC_ONLY_REMOTE_DNS_URL = dohUrl();
  if (!origin.dohRecords["origin.fixture.test"]) {
    origin.dohRecords = { "origin.fixture.test": { A: [PUBLIC_V4] } };
  }
  return safeOutboundFetch(`https://origin.fixture.test:${origin.port}${path}`, {
    guard: "public-only",
    proxyConfig: proxyUrl,
    timeoutMs: 5000,
    retry: false,
    ...extra,
  });
}

/** Records every local resolution (callback and promise APIs) while `run` executes. */
async function withLocalDnsSpy(run: () => Promise<void>) {
  const names: string[] = [];
  const callbackLookup = dns.lookup;
  dns.lookup = ((hostname: string, ...rest: unknown[]) => {
    names.push(hostname);
    return Reflect.apply(callbackLookup, dns, [hostname, ...rest]);
  }) as unknown as typeof dns.lookup;
  dns.promises.lookup = ((hostname: string, ...rest: unknown[]) => {
    names.push(hostname);
    return Reflect.apply(originalPromisesLookup, dns.promises, [hostname, ...rest]);
  }) as unknown as typeof dns.promises.lookup;
  await run();
  return names;
}

async function assertDohProxySuccess(proxy: ConnectFixture, proxyUrl: string, sni: string | null) {
  const path = `/doh-${proxy.port}`;
  const names = await withLocalDnsSpy(async () => {
    const response = await realDohFetch(proxyUrl, path);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true, path });
  });
  assert.ok(proxy.records.length >= 2, `CONNECT tunnels: ${JSON.stringify(proxy.records)}`);
  for (const record of proxy.records) {
    if (sni === null) assert.ok(!record.servername, `unexpected proxy SNI ${record.servername}`);
    else assert.equal(record.servername, sni);
  }
  assert.deepEqual(
    destinations(proxy).map((record) => record.authority),
    [`${PUBLIC_V4}:${origin.port}`]
  );
  assert.ok(origin.dohQueries.length >= 2);
  assert.equal(origin.requests.length, 1);
  assert.equal(origin.requests[0].host, `origin.fixture.test:${origin.port}`);
  assert.equal(origin.requests[0].servername, "origin.fixture.test");
  assert.ok(!names.includes("origin.fixture.test"), `resolved locally: ${names.join(",")}`);
  assert.ok(!names.includes("doh.fixture.test"), `resolved locally: ${names.join(",")}`);
}

async function assertDohProxyRefused(proxy: ConnectFixture, proxyUrl: string) {
  await assert.rejects(realDohFetch(proxyUrl, "/refused"), (error) => {
    assertSafeError(error, "NETWORK_ERROR");
    return true;
  });
  assert.deepEqual(proxy.records, []);
  assert.equal(origin.dohQueries.length, 0);
  assert.equal(origin.requests.length, 0);
}

test("P2-2: IPv4-literal HTTPS proxy + real DoH: no SNI, IP SAN verified, pinned", async () => {
  const proxy = v4Proxies.ok;
  await assertDohProxySuccess(proxy, `https://127.0.0.1:${proxy.port}`, null);
});

test("P2-2: IPv4-literal HTTPS proxy with a wrong IP SAN or an untrusted CA fails closed", async () => {
  await assertDohProxyRefused(v4Proxies.wrong, `https://127.0.0.1:${v4Proxies.wrong.port}`);
  await assertDohProxyRefused(v4Proxies.untrusted, `https://127.0.0.1:${v4Proxies.untrusted.port}`);
});

test("P2-2: named HTTPS proxy + real DoH keeps SNI; a wrong DNS SAN fails closed", async () => {
  const proxy = v4Proxies.named;
  await assertDohProxySuccess(proxy, `https://localhost:${proxy.port}`, "localhost");
  origin.requests.length = 0;
  origin.dohQueries.length = 0;
  await assertDohProxyRefused(
    v4Proxies.namedWrong,
    `https://localhost:${v4Proxies.namedWrong.port}`
  );
});

test("P2-2: IPv6-literal HTTPS proxy + real DoH (when ::1 binds)", async (t) => {
  if (!v6Proxies) {
    t.skip(v6SkipReason);
    return;
  }
  await assertDohProxySuccess(v6Proxies.ok, `https://[::1]:${v6Proxies.ok.port}`, null);
  origin.requests.length = 0;
  origin.dohQueries.length = 0;
  await assertDohProxyRefused(v6Proxies.wrong, `https://[::1]:${v6Proxies.wrong.port}`);
  await assertDohProxyRefused(v6Proxies.untrusted, `https://[::1]:${v6Proxies.untrusted.port}`);
});

test("P2-2: real DoH over an IP-literal HTTPS proxy still blocks private answers and hops", async () => {
  const proxyUrl = `https://127.0.0.1:${v4Proxies.ok.port}`;
  origin.dohRecords = { "origin.fixture.test": { A: ["127.0.0.1"] } };
  await assert.rejects(realDohFetch(proxyUrl, "/private-answer"), (error) => {
    assertSafeError(error, "URL_GUARD_BLOCKED");
    return true;
  });
  assert.equal(origin.requests.length, 0);
  assert.deepEqual(destinations(v4Proxies.ok), []);

  origin.dohRecords = { "origin.fixture.test": { A: [PUBLIC_V4] } };
  origin.routes.set("/hop", (_req, res) => {
    res.writeHead(302, { location: "http://169.254.169.254/latest/meta-data" }).end();
  });
  await assert.rejects(realDohFetch(proxyUrl, "/hop", { allowRedirect: true }), (error) => {
    assertSafeError(error, "URL_GUARD_BLOCKED");
    return true;
  });
  assert.equal(origin.requests.length, 1);
  assert.equal(state.secretHits, 0);
});
