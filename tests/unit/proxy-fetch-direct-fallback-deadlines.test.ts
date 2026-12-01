/**
 * Codex round 11 [P2-1]: the blocking control-plane reachability probe in
 * `runWithProxyContext(..., { directFallbackOnUnreachable: true, signal, timeoutMs })` shares the
 * caller's deadline and abort signal with the `?family=` pre-check and the dispatch:
 *
 *  - a pre-aborted signal or a spent budget stops before any probe, lookup or callback;
 *  - a slow probe is cut at the deadline / on abort, its signal is aborted, it never falls back
 *    to direct and never poisons the proxy health cache;
 *  - the family lookup after a slow probe only gets what is left of the budget;
 *  - a family failure or a probe result that lands past the deadline never goes direct;
 *  - errors carry no proxy credentials and classify as TIMEOUT (504) in safeOutboundFetch.
 *
 * Local fixtures only: the probe and the proxy-host lookup are stubs (or a 127.0.0.1 server) and
 * `*.fixture.test` names never reach real DNS.
 */
import test, { after, afterEach, before } from "node:test";
import assert from "node:assert/strict";
import dns from "node:dns";
import net from "node:net";
import { clearProxyEnv, PROXY_ENV_NAMES, snapshotEnv } from "./_helpers/proxyDnsFixtures.ts";

const { resolveEffectiveProxyRoute, runWithProxyContext, runWithProxyContextOrDirect } =
  await import("../../open-sse/utils/proxyFetch.ts");
const { proxyConfigToUrl } = await import("../../open-sse/utils/proxyDispatcher.ts");
const { __clearFamilyCheckCacheForTest, assertHostnameSupportsFamilyBounded } =
  await import("../../open-sse/utils/proxyFamilyResolve.ts");
const {
  __setProxyHealthTcpCheckForTesting,
  getCachedProxyHealth,
  invalidateProxyHealth,
  isProxyReachable,
} = await import("../../src/lib/proxyHealth.ts");
const { SafeOutboundFetchError, getSafeOutboundFetchErrorStatus, safeOutboundFetch } =
  await import("../../src/shared/network/safeOutboundFetch.ts");

type Answer = { address: string; family: number };
type CodedError = Error & { code?: string; cause?: unknown };
type SafeError = InstanceType<typeof SafeOutboundFetchError>;

const FLAG = "OMNIROUTE_CONTROL_PLANE_PROXY_DIRECT_FALLBACK";
const DIRECT = { directFallbackOnUnreachable: true } as const;
const TARGET = "https://origin.fixture.test/v1/models";
const CRED_PROXY = "http://alice:s3cr3t-r11-pass@r11-cred.fixture.test:8080?family=ipv4";
const SECRETS = ["alice", "s3cr3t-r11-pass"];

const restoreEnv = snapshotEnv([...PROXY_ENV_NAMES, FLAG]);
const originalDnsLookup = dns.promises.lookup;
const originalFetch = globalThis.fetch;
const unhandled: unknown[] = [];
const onUnhandled = (reason: unknown) => unhandled.push(reason);
let pending: Array<Promise<unknown>> = [];
const usedProxyUrls = new Set<string>();

before(() => {
  clearProxyEnv();
  process.env[FLAG] = "true";
  process.on("unhandledRejection", onUnhandled);
});

afterEach(async () => {
  await drain();
  __setProxyHealthTcpCheckForTesting(null);
  dns.promises.lookup = originalDnsLookup;
  globalThis.fetch = originalFetch;
  __clearFamilyCheckCacheForTest();
  for (const url of usedProxyUrls) invalidateProxyHealth(url);
  usedProxyUrls.clear();
  process.env[FLAG] = "true";
});

after(() => {
  process.off("unhandledRejection", onUnhandled);
  restoreEnv();
});

/** Let abandoned probes / lookups settle, then assert none of them went unhandled. */
async function drain() {
  await Promise.all(pending);
  pending = [];
  await new Promise((resolve) => setImmediate(resolve));
}

async function assertNoUnhandled() {
  await drain();
  assert.deepEqual(unhandled, []);
}

/** Cache key used by isProxyReachable for a proxy config (also cleared after each test). */
function healthKey(proxy: string): string {
  const url = proxyConfigToUrl(proxy);
  assert.ok(url);
  usedProxyUrls.add(url);
  return url;
}

/** Block the event loop: lets a stub "finish" past the deadline before any timer can fire. */
function spin(ms: number) {
  const until = Date.now() + ms;
  while (Date.now() < until);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Stub the TCP probe: answers `outcome` after `delayMs`, ignoring its signal like a slow probe. */
function stubProbe(delayMs: number, outcome: boolean | "reject", opts: { spinMs?: number } = {}) {
  const state = { calls: 0, signals: [] as Array<AbortSignal | null | undefined> };
  __setProxyHealthTcpCheckForTesting((_host, _port, _timeoutMs, signal) => {
    state.calls += 1;
    state.signals.push(signal);
    if (opts.spinMs !== undefined) {
      spin(opts.spinMs);
      return outcome === "reject"
        ? Promise.reject(new Error("probe failed"))
        : Promise.resolve(outcome);
    }
    const result = new Promise<boolean>((resolve, reject) =>
      setTimeout(
        () => (outcome === "reject" ? reject(new Error("late probe failure")) : resolve(outcome)),
        delayMs
      )
    );
    pending.push(result.catch(() => {}));
    return result;
  });
  return state;
}

/** Stub the proxy-host family lookup (node:dns promises.lookup). */
function stubLookup(
  delayMs: number,
  answer: Answer[] | "ENOTFOUND",
  opts: { spinMs?: number } = {}
) {
  const state = { calls: 0, startedAt: [] as number[] };
  const lookup = (): Promise<Answer[]> => {
    state.calls += 1;
    state.startedAt.push(Date.now());
    const fail = () => Object.assign(new Error("getaddrinfo ENOTFOUND"), { code: "ENOTFOUND" });
    if (opts.spinMs !== undefined) {
      spin(opts.spinMs);
      return answer === "ENOTFOUND" ? Promise.reject(fail()) : Promise.resolve(answer);
    }
    const result = new Promise<Answer[]>((resolve, reject) =>
      setTimeout(() => (answer === "ENOTFOUND" ? reject(fail()) : resolve(answer)), delayMs)
    );
    pending.push(result.catch(() => {}));
    return result;
  };
  dns.promises.lookup = lookup as unknown as typeof dns.promises.lookup;
  return state;
}

/** The callback handed to runWithProxyContext: records the effective route it ran under. */
function callbackSpy() {
  const state = { calls: 0, routes: [] as Array<{ kind: string; source?: string }> };
  const fn = async () => {
    state.calls += 1;
    const route = resolveEffectiveProxyRoute(TARGET);
    state.routes.push({ kind: route.kind, source: route.source });
    return "callback-result";
  };
  return { state, fn };
}

function assertCode(error: unknown, code: string) {
  const err = error as CodedError;
  assert.equal(err.code, code, String(err?.message));
  if (code === "PROXY_FAMILY_ABORTED") assert.equal(err.name, "AbortError");
  return true;
}

function assertNoSecrets(error: unknown) {
  const err = error as CodedError;
  const cause = err.cause as CodedError | undefined;
  const text = [err.message, err.stack, String(cause ?? ""), cause?.message, cause?.stack].join(
    "\n"
  );
  for (const secret of SECRETS) assert.ok(!text.includes(secret), `leaked ${secret}: ${text}`);
}

// ── Pre-aborted signal / spent budget ───────────────────────────────────────────────────────

test("R11: a pre-aborted signal stops before the probe, lookup and callback", async () => {
  const probe = stubProbe(0, false);
  const lookup = stubLookup(0, [{ address: "203.0.113.5", family: 4 }]);
  const cb = callbackSpy();
  const ac = new AbortController();
  const reason = new Error("caller cancelled");
  ac.abort(reason);
  await assert.rejects(
    runWithProxyContext("http://r11-pre.fixture.test:8080?family=ipv4", cb.fn, {
      ...DIRECT,
      signal: ac.signal,
      timeoutMs: 5000,
    }),
    (error) => assertCode(error, "PROXY_FAMILY_ABORTED") && (error as CodedError).cause === reason
  );
  assert.deepEqual([probe.calls, lookup.calls, cb.state.calls], [0, 0, 0]);
  await assertNoUnhandled();
});

for (const timeoutMs of [0, -5]) {
  test(`R11: timeoutMs ${timeoutMs} stops before the probe, lookup and callback`, async () => {
    const probe = stubProbe(0, false);
    const lookup = stubLookup(0, [{ address: "203.0.113.5", family: 4 }]);
    const cb = callbackSpy();
    await assert.rejects(
      runWithProxyContext("http://r11-zero.fixture.test:8080?family=ipv4", cb.fn, {
        ...DIRECT,
        timeoutMs,
      }),
      (error) => assertCode(error, "PROXY_FAMILY_TIMEOUT")
    );
    assert.deepEqual([probe.calls, lookup.calls, cb.state.calls], [0, 0, 0]);
    await assertNoUnhandled();
  });
}

// ── Sub-case A: slow UNREACHABLE probe ──────────────────────────────────────────────────────

for (const outcome of [false, "reject"] as const) {
  test(`R11 A1: caller abort cuts a slow unreachable probe (late ${outcome}), no direct`, async () => {
    const proxy = "http://r11-a1.fixture.test:8080";
    const key = healthKey(proxy);
    const probe = stubProbe(100, outcome);
    const cb = callbackSpy();
    const ac = new AbortController();
    const reason = new Error("caller cancelled mid-probe");
    setTimeout(() => ac.abort(reason), 10);
    const startedAt = Date.now();
    await assert.rejects(
      runWithProxyContext(proxy, cb.fn, { ...DIRECT, signal: ac.signal, timeoutMs: 20 }),
      (error) => assertCode(error, "PROXY_FAMILY_ABORTED") && (error as CodedError).cause === reason
    );
    assert.ok(Date.now() - startedAt < 80, `took ${Date.now() - startedAt}ms`);
    assert.equal(cb.state.calls, 0, "no runDirect() after the caller aborted");
    assert.equal(probe.calls, 1);
    assert.equal(probe.signals[0]?.aborted, true, "the probe's own signal is aborted");
    await drain();
    assert.equal(getCachedProxyHealth(key), null, "an abandoned probe never poisons the cache");
    assert.equal(cb.state.calls, 0);
    await assertNoUnhandled();
  });

  test(`R11 A2: the deadline cuts a slow unreachable probe (late ${outcome}), no direct`, async () => {
    const proxy = "http://r11-a2.fixture.test:8080";
    const key = healthKey(proxy);
    const probe = stubProbe(100, outcome);
    const cb = callbackSpy();
    const startedAt = Date.now();
    await assert.rejects(runWithProxyContext(proxy, cb.fn, { ...DIRECT, timeoutMs: 20 }), (error) =>
      assertCode(error, "PROXY_FAMILY_TIMEOUT")
    );
    assert.ok(Date.now() - startedAt < 80, `took ${Date.now() - startedAt}ms`);
    assert.equal(cb.state.calls, 0, "no runDirect() past the deadline");
    assert.equal(probe.signals[0]?.aborted, true, "the probe's own signal is aborted");
    await drain();
    assert.equal(getCachedProxyHealth(key), null, "an abandoned probe never poisons the cache");
    await assertNoUnhandled();
  });
}

test("R11 A3: a bounded caller times out on a shared probe without disturbing it", async () => {
  const proxy = "http://r11-a3.fixture.test:8080";
  const key = healthKey(proxy);
  const probe = stubProbe(100, true);
  const cb = callbackSpy();
  const shared = isProxyReachable(key);
  const startedAt = Date.now();
  await assert.rejects(runWithProxyContext(proxy, cb.fn, { ...DIRECT, timeoutMs: 20 }), (error) =>
    assertCode(error, "PROXY_FAMILY_TIMEOUT")
  );
  const elapsed = Date.now() - startedAt;
  assert.ok(elapsed >= 15 && elapsed < 80, `took ${elapsed}ms`);
  assert.equal(cb.state.calls, 0);
  assert.equal(await shared, true, "the earlier caller's shared probe still completes");
  assert.equal(probe.calls, 1, "the bounded caller joined the shared probe");
  assert.equal(probe.signals[0], undefined, "the shared probe is not cancellable by others");
  assert.equal(getCachedProxyHealth(key), true);
  await assertNoUnhandled();
});

// ── Sub-case B: slow REACHABLE probe + ?family= ─────────────────────────────────────────────

test("R11 B1: a probe that spends the budget starts no family lookup", async () => {
  const proxy = "http://r11-b1.fixture.test:8080?family=ipv4";
  healthKey(proxy);
  stubProbe(80, true);
  const lookup = stubLookup(200, [{ address: "203.0.113.5", family: 4 }]);
  const cb = callbackSpy();
  const startedAt = Date.now();
  await assert.rejects(runWithProxyContext(proxy, cb.fn, { ...DIRECT, timeoutMs: 20 }), (error) =>
    assertCode(error, "PROXY_FAMILY_TIMEOUT")
  );
  assert.ok(Date.now() - startedAt < 70, `took ${Date.now() - startedAt}ms`);
  await drain();
  assert.deepEqual([lookup.calls, cb.state.calls], [0, 0]);
  await assertNoUnhandled();
});

test("R11 B2: the family lookup after a slow probe only gets the remaining budget", async () => {
  const proxy = "http://r11-b2.fixture.test:8080?family=ipv4";
  healthKey(proxy);
  stubProbe(25, true);
  const lookup = stubLookup(200, [{ address: "203.0.113.5", family: 4 }]);
  const cb = callbackSpy();
  const startedAt = Date.now();
  let rejectedAt = 0;
  await assert.rejects(runWithProxyContext(proxy, cb.fn, { ...DIRECT, timeoutMs: 55 }), (error) => {
    rejectedAt = Date.now();
    return assertCode(error, "PROXY_FAMILY_TIMEOUT");
  });
  assert.equal(lookup.calls, 1);
  const lookupStart = lookup.startedAt[0] - startedAt;
  const lookupWindow = rejectedAt - lookup.startedAt[0];
  assert.ok(lookupStart >= 20, `lookup started after the probe (at ${lookupStart}ms)`);
  assert.ok(lookupWindow < 50, `lookup got ${lookupWindow}ms, not a fresh 55ms window`);
  assert.ok(rejectedAt - startedAt < 95, `took ${rejectedAt - startedAt}ms`);
  assert.equal(cb.state.calls, 0);
  await assertNoUnhandled();
});

test("R11 B3: a family failure landing past the deadline is a timeout, never direct", async () => {
  const proxy = "http://r11-b3.fixture.test:8080?family=ipv4";
  healthKey(proxy);
  stubProbe(10, true);
  // Fails ENOTFOUND only after blocking past the deadline, before the bound's timer can fire.
  stubLookup(0, "ENOTFOUND", { spinMs: 40 });
  const cb = callbackSpy();
  await assert.rejects(runWithProxyContext(proxy, cb.fn, { ...DIRECT, timeoutMs: 30 }), (error) =>
    assertCode(error, "PROXY_FAMILY_TIMEOUT")
  );
  assert.equal(cb.state.calls, 0, "no runDirect() after the deadline");
  await assertNoUnhandled();
});

test("R11 B3: a family failure landing after a caller abort is an abort, never direct", async () => {
  const proxy = "http://r11-b3a.fixture.test:8080?family=ipv4";
  healthKey(proxy);
  stubProbe(5, true);
  const ac = new AbortController();
  const reason = new Error("caller cancelled during lookup");
  const lookup = (): Promise<Answer[]> => {
    ac.abort(reason);
    return Promise.reject(Object.assign(new Error("getaddrinfo ENOTFOUND"), { code: "ENOTFOUND" }));
  };
  dns.promises.lookup = lookup as unknown as typeof dns.promises.lookup;
  const cb = callbackSpy();
  await assert.rejects(
    runWithProxyContext(proxy, cb.fn, { ...DIRECT, signal: ac.signal, timeoutMs: 5000 }),
    (error) => assertCode(error, "PROXY_FAMILY_ABORTED") && (error as CodedError).cause === reason
  );
  assert.equal(cb.state.calls, 0);
  await assertNoUnhandled();
});

test("R11 B: a family check that succeeds past the deadline does not dispatch", async () => {
  const proxy = "http://r11-b4.fixture.test:8080?family=ipv4";
  healthKey(proxy);
  stubProbe(5, true);
  stubLookup(0, [{ address: "203.0.113.5", family: 4 }], { spinMs: 40 });
  const cb = callbackSpy();
  await assert.rejects(runWithProxyContext(proxy, cb.fn, { ...DIRECT, timeoutMs: 30 }), (error) =>
    assertCode(error, "PROXY_FAMILY_TIMEOUT")
  );
  assert.equal(cb.state.calls, 0);
  await assertNoUnhandled();
});

// ── Sub-case C: slow REACHABLE probe, proxy without ?family= ────────────────────────────────

test("R11 C: a reachable probe that spends the budget never enters the proxy context", async () => {
  const proxy = "http://r11-c.fixture.test:8080";
  healthKey(proxy);
  stubProbe(80, true);
  const cb = callbackSpy();
  const startedAt = Date.now();
  await assert.rejects(runWithProxyContext(proxy, cb.fn, { ...DIRECT, timeoutMs: 20 }), (error) =>
    assertCode(error, "PROXY_FAMILY_TIMEOUT")
  );
  assert.ok(Date.now() - startedAt < 70, `took ${Date.now() - startedAt}ms`);
  await drain();
  assert.equal(cb.state.calls, 0);
  await assertNoUnhandled();
});

for (const outcome of [true, false] as const) {
  test(`R11 C: a probe answering ${outcome} right past the deadline does not dispatch`, async () => {
    const proxy = `http://r11-c-edge-${outcome}.fixture.test:8080`;
    const key = healthKey(proxy);
    // Settles in a microtask after blocking 25ms: ahead of the 20ms bound timer.
    stubProbe(0, outcome, { spinMs: 25 });
    const cb = callbackSpy();
    await assert.rejects(runWithProxyContext(proxy, cb.fn, { ...DIRECT, timeoutMs: 20 }), (error) =>
      assertCode(error, "PROXY_FAMILY_TIMEOUT")
    );
    assert.equal(cb.state.calls, 0, "neither proxyContext.run() nor runDirect()");
    assert.equal(getCachedProxyHealth(key), outcome, "an in-time probe result is still cached");
    await assertNoUnhandled();
  });
}

test("R11 C: a probe whose resolution aborts the caller does not dispatch", async () => {
  const proxy = "http://r11-c-abort.fixture.test:8080";
  healthKey(proxy);
  const ac = new AbortController();
  __setProxyHealthTcpCheckForTesting(async () => {
    ac.abort(new Error("caller cancelled at probe end"));
    return true;
  });
  const cb = callbackSpy();
  await assert.rejects(
    runWithProxyContext(proxy, cb.fn, { ...DIRECT, signal: ac.signal, timeoutMs: 5000 }),
    (error) => assertCode(error, "PROXY_FAMILY_ABORTED")
  );
  assert.equal(cb.state.calls, 0);
  await assertNoUnhandled();
});

// ── Controls within budget ──────────────────────────────────────────────────────────────────

test("R11 control: a reachable proxy within budget runs the callback through the proxy", async () => {
  const proxy = "http://r11-ok.fixture.test:8080?family=ipv4";
  const key = healthKey(proxy);
  const probe = stubProbe(2, true);
  stubLookup(2, [{ address: "203.0.113.5", family: 4 }]);
  const cb = callbackSpy();
  const result = await runWithProxyContext(proxy, cb.fn, { ...DIRECT, timeoutMs: 5000 });
  assert.equal(result, "callback-result");
  assert.equal(cb.state.calls, 1);
  assert.equal(cb.state.routes[0].kind, "proxy");
  assert.equal(probe.signals[0]?.aborted, false);
  assert.equal(getCachedProxyHealth(key), true);
  await assertNoUnhandled();
});

test("R11 control: an unreachable proxy within budget falls back to direct", async () => {
  const proxy = "http://r11-down.fixture.test:8080";
  const key = healthKey(proxy);
  stubProbe(2, false);
  const cb = callbackSpy();
  const result = await runWithProxyContextOrDirect(proxy, cb.fn, { timeoutMs: 5000 });
  assert.equal(result, "callback-result");
  assert.equal(cb.state.calls, 1);
  assert.deepEqual(cb.state.routes[0], { kind: "direct", source: "direct-context" });
  assert.equal(getCachedProxyHealth(key), false);
  await assertNoUnhandled();
});

test("R11 control: the real loopback tcpCheck honours abort, reachability and refusal", async () => {
  let connections = 0;
  const server = net.createServer((socket) => {
    connections += 1;
    socket.destroy();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as net.AddressInfo).port;
  const live = `http://127.0.0.1:${port}`;
  const liveKey = healthKey(live);
  try {
    const aborted = new AbortController();
    aborted.abort();
    const pre = await isProxyReachable(liveKey, 500, 1000, { signal: aborted.signal });
    assert.equal(pre, false);
    await sleep(20);
    assert.equal(connections, 0, "a pre-aborted probe opens no connection");
    assert.equal(getCachedProxyHealth(liveKey), null, "and writes no cache entry");

    const cb = callbackSpy();
    const result = await runWithProxyContext(live, cb.fn, { ...DIRECT, timeoutMs: 5000 });
    assert.equal(result, "callback-result");
    assert.equal(cb.state.routes[0].kind, "proxy");
    assert.ok(await waitFor(() => connections === 1), `connections=${connections}`);
    assert.equal(getCachedProxyHealth(liveKey), true);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  // The just-closed port refuses: the bounded real probe answers false within budget.
  invalidateProxyHealth(liveKey);
  const cb = callbackSpy();
  const result = await runWithProxyContext(live, cb.fn, { ...DIRECT, timeoutMs: 5000 });
  assert.equal(result, "callback-result");
  assert.deepEqual(cb.state.routes[0], { kind: "direct", source: "direct-context" });
  assert.equal(getCachedProxyHealth(liveKey), false);
  await assertNoUnhandled();
});

async function waitFor(check: () => boolean, limitMs = 1000): Promise<boolean> {
  const until = Date.now() + limitMs;
  while (!check() && Date.now() < until) await sleep(5);
  return check();
}

// ── Credential redaction & safeOutboundFetch classification ─────────────────────────────────

test("R11: probe timeout / abort errors never leak proxy credentials", async () => {
  healthKey(CRED_PROXY);
  stubProbe(100, false);
  const cb = callbackSpy();
  await assert.rejects(
    runWithProxyContext(CRED_PROXY, cb.fn, { ...DIRECT, timeoutMs: 20 }),
    (error) => assertCode(error, "PROXY_FAMILY_TIMEOUT") && (assertNoSecrets(error), true)
  );
  const ac = new AbortController();
  setTimeout(() => ac.abort(new Error("caller cancelled")), 10);
  await assert.rejects(
    runWithProxyContext(CRED_PROXY, cb.fn, { ...DIRECT, signal: ac.signal, timeoutMs: 5000 }),
    (error) => assertCode(error, "PROXY_FAMILY_ABORTED") && (assertNoSecrets(error), true)
  );
  assert.equal(cb.state.calls, 0);
  await assertNoUnhandled();
});

function assertSafeTimeout(error: unknown, retryable?: boolean) {
  assert.ok(error instanceof SafeOutboundFetchError, `expected SafeOutboundFetchError: ${error}`);
  const err = error as SafeError;
  assert.equal(err.code, "TIMEOUT", err.message);
  assert.equal(getSafeOutboundFetchErrorStatus(err), 504);
  if (retryable !== undefined) assert.equal(err.isRetryable, retryable);
  assertNoSecrets(err);
  return true;
}

/** Global fetch spy: any call is an (unexpected) dispatch, proxied or direct. */
function fetchSpy() {
  const state = { calls: 0 };
  globalThis.fetch = (async () => {
    state.calls += 1;
    throw new Error("no dispatch expected");
  }) as typeof globalThis.fetch;
  return state;
}

const CRED_PROXY_CONFIG = {
  type: "http",
  host: "r11-sof.fixture.test",
  port: 8080,
  username: "alice",
  password: "s3cr3t-r11-pass",
  family: "ipv4",
};

test("R11: safeOutboundFetch's own proxy path times out / aborts as TIMEOUT 504", async () => {
  const lookup = stubLookup(200, [{ address: "203.0.113.5", family: 4 }]);
  const spy = fetchSpy();
  const options = { proxyConfig: CRED_PROXY_CONFIG, retry: false as const };
  await assert.rejects(safeOutboundFetch(TARGET, { ...options, timeoutMs: 20 }), (error) =>
    assertSafeTimeout(error)
  );
  __clearFamilyCheckCacheForTest();
  const ac = new AbortController();
  setTimeout(() => ac.abort(new Error("caller cancelled")), 10);
  await assert.rejects(
    safeOutboundFetch(TARGET, { ...options, signal: ac.signal, timeoutMs: 5000 }),
    (error) => assertSafeTimeout(error, false)
  );
  assert.ok(lookup.calls >= 1);
  assert.equal(spy.calls, 0, "no proxied or direct dispatch");
  await assertNoUnhandled();
});

test("R11: runWithProxyContext's bounded-probe errors classify as TIMEOUT 504", async () => {
  healthKey(CRED_PROXY);
  stubProbe(100, false);
  const direct = callbackSpy();
  for (const mode of ["timeout", "abort"] as const) {
    const ac = new AbortController();
    if (mode === "abort") setTimeout(() => ac.abort(new Error("caller cancelled")), 10);
    // A nested control-plane call inside the dispatch surfaces the PROXY_FAMILY_* error.
    globalThis.fetch = (async () =>
      runWithProxyContextOrDirect(CRED_PROXY, direct.fn, {
        signal: ac.signal,
        timeoutMs: mode === "timeout" ? 20 : 5000,
      })) as unknown as typeof globalThis.fetch;
    await assert.rejects(
      safeOutboundFetch(TARGET, { signal: ac.signal, timeoutMs: 5000, retry: false }),
      (error) => {
        assertSafeTimeout(error, mode === "abort" ? false : undefined);
        // On a caller abort fetchWithTimeout reports its own FetchTimeoutError instead.
        const cause = (error as SafeError).cause as CodedError;
        return mode === "abort" || cause.code === "PROXY_FAMILY_TIMEOUT";
      }
    );
  }
  assert.equal(direct.state.calls, 0, "no accidental direct fallback");
  await assertNoUnhandled();
});

// ── Codex R12: an abort / spent budget right after the call, before the queued microtask ────

test("R12 P2-3: a synchronous abort right after a direct call never runs the callback", async () => {
  const cb = callbackSpy();
  const ac = new AbortController();
  const reason = new Error("caller cancelled right after the call");
  const run = runWithProxyContext(null, cb.fn, { signal: ac.signal, timeoutMs: 5000 });
  ac.abort(reason);
  await assert.rejects(
    run,
    (error) => assertCode(error, "PROXY_FAMILY_ABORTED") && (error as CodedError).cause === reason
  );
  assert.equal(cb.state.calls, 0);
  await assertNoUnhandled();
});

test("R12 P2-3: a budget spent synchronously right after the call never runs it", async () => {
  const cb = callbackSpy();
  const run = runWithProxyContext(null, cb.fn, { timeoutMs: 10 });
  spin(20);
  await assert.rejects(run, (error) => assertCode(error, "PROXY_FAMILY_TIMEOUT"));
  assert.equal(cb.state.calls, 0);
  await assertNoUnhandled();
});

test("R12 P2-3: nested same-context and non-blocking proxy calls honour a sync abort", async () => {
  const proxy = "http://r12-nested.fixture.test:8080";
  healthKey(proxy);
  stubProbe(2, true);
  const inner = callbackSpy();
  const nested = runWithProxyContext(proxy, () => {
    const ac = new AbortController();
    const run = runWithProxyContext(proxy, inner.fn, { signal: ac.signal, timeoutMs: 5000 });
    ac.abort();
    return run;
  });
  await assert.rejects(nested, (error) => assertCode(error, "PROXY_FAMILY_ABORTED"));
  assert.equal(inner.state.calls, 0, "nested same-context call");

  // Non-blocking probe (no ?family=, no direct fallback), reachable or already cached down.
  for (const reachable of [true, false]) {
    const proxyUrl = `http://r12-nonblocking-${reachable}.fixture.test:8080`;
    const key = healthKey(proxyUrl);
    stubProbe(2, reachable);
    if (!reachable) assert.equal(await isProxyReachable(key), false, "primed: cached down");
    const cb = callbackSpy();
    const ac = new AbortController();
    const run = runWithProxyContext(proxyUrl, cb.fn, { signal: ac.signal, timeoutMs: 5000 });
    ac.abort();
    await assert.rejects(run, (error) => assertCode(error, "PROXY_FAMILY_ABORTED"));
    assert.equal(cb.state.calls, 0, `non-blocking proxy (reachable=${reachable})`);
  }
  await assertNoUnhandled();
});

function familyLookupSpy() {
  const state = { calls: 0 };
  const lookupFn = async (): Promise<Answer[]> => {
    state.calls += 1;
    return [{ address: "203.0.113.5", family: 4 }];
  };
  return { state, lookupFn };
}

test("R12 P3-1: a sync abort before the queued family lookup starts no lookup", async () => {
  const host = "r12-queued-abort.fixture.test";
  const spy = familyLookupSpy();
  const ac = new AbortController();
  const bounded = { signal: ac.signal, timeoutMs: 5000, lookupFn: spy.lookupFn };
  const check = assertHostnameSupportsFamilyBounded(host, 4, bounded);
  ac.abort();
  await assert.rejects(check, (error) => assertCode(error, "PROXY_FAMILY_ABORTED"));
  await drain();
  assert.equal(spy.state.calls, 0, "no lookup after the abort");
  // Nothing was cached: a normal check still runs the lookup.
  await assertHostnameSupportsFamilyBounded(host, 4, { timeoutMs: 5000, lookupFn: spy.lookupFn });
  assert.equal(spy.state.calls, 1);
  await assertNoUnhandled();
});

test("R12 P3-1: a budget spent before the queued family lookup starts no lookup", async () => {
  const host = "r12-queued-timeout.fixture.test";
  const spy = familyLookupSpy();
  const check = assertHostnameSupportsFamilyBounded(host, 4, {
    timeoutMs: 10,
    lookupFn: spy.lookupFn,
  });
  spin(20);
  await assert.rejects(check, (error) => assertCode(error, "PROXY_FAMILY_TIMEOUT"));
  await drain();
  assert.equal(spy.state.calls, 0, "no lookup past the deadline");
  await assertHostnameSupportsFamilyBounded(host, 4, { timeoutMs: 5000, lookupFn: spy.lookupFn });
  assert.equal(spy.state.calls, 1, "the family-check cache was not populated");
  await assertNoUnhandled();
});
