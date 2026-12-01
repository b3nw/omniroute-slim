/**
 * Proxy-aware `public-only` (companion to safe-outbound-fetch-proxy-dns-security.test.ts):
 * effective-route precedence (shared by proxyFetch and safeOutboundFetch), generic proxies and
 * edge relays failing closed, the operator allowlist's canonical matching, IP literals through
 * generic proxies, private answers on direct routes, redirect re-validation, and retries. Local
 * fixtures only (a SOCKS5 proxy, an HTTP CONNECT proxy and a plain-HTTP origin on 127.0.0.1).
 */
import test, { after, afterEach, before } from "node:test";
import assert from "node:assert/strict";
import {
  clearProxyEnv,
  PROXY_ENV_NAMES,
  snapshotEnv,
  startConnectProxy,
  startHttpOrigin,
  startSocks5Proxy,
  type ConnectFixture,
  type SocksFixture,
} from "./_helpers/proxyDnsFixtures.ts";

const { SafeOutboundFetchError, safeOutboundFetch } =
  await import("../../src/shared/network/safeOutboundFetch.ts");
const {
  resolveEffectiveProxyRoute,
  resolveProxyForRequest,
  runWithDirectFetchContext,
  runWithProxyContext,
} = await import("../../open-sse/utils/proxyFetch.ts");
const { resolveEffectiveOutboundRoute } = await import("../../open-sse/utils/proxyRoute.ts");
const { clearDispatcherCache } = await import("../../open-sse/utils/proxyDispatcher.ts");
const { canonicalRouteKey, parseTrustedEgressAllowlist } =
  await import("../../src/shared/network/safeOutboundProxyPolicy.ts");

type SafeError = InstanceType<typeof SafeOutboundFetchError>;
type Answer = { address: string; family: number };
type FetchCall = { url: string; init: RequestInit };

const originalFetch = globalThis.fetch;
const restoreEnv = snapshotEnv([...PROXY_ENV_NAMES, "ENABLE_SOCKS5_PROXY"]);
const PUBLIC = { address: "93.184.216.34", family: 4 };
const TARGET = "https://api.fixture.test/v1/models";

let socks: SocksFixture;
let connect: ConnectFixture;
let httpOrigin: Awaited<ReturnType<typeof startHttpOrigin>>;

before(async () => {
  clearProxyEnv();
  socks = await startSocks5Proxy();
  connect = await startConnectProxy();
  httpOrigin = await startHttpOrigin();
});

afterEach(() => {
  clearProxyEnv();
  delete process.env.ENABLE_SOCKS5_PROXY;
  globalThis.fetch = originalFetch;
  clearDispatcherCache();
  socks.records.length = 0;
  connect.records.length = 0;
  httpOrigin.requests.length = 0;
});

after(async () => {
  clearDispatcherCache();
  await Promise.all([socks.close(), connect.close(), httpOrigin.close()]);
  restoreEnv();
});

function isSafeError(error: unknown, code: string): boolean {
  assert.ok(error instanceof SafeOutboundFetchError, `expected SafeOutboundFetchError: ${error}`);
  assert.equal((error as SafeError).code, code, (error as Error).message);
  return true;
}

function lookupSpy(answer: (host: string) => Answer[] | Promise<Answer[]> = () => [PUBLIC]) {
  const calls: string[] = [];
  const lookup = async (host: string) => {
    calls.push(host);
    return answer(host);
  };
  return { calls, lookup };
}

/** Mock fetch; `respond` builds each response from the call index and the request. */
function installFetch(respond: (index: number, call: FetchCall) => Response | Promise<Response>) {
  const calls: FetchCall[] = [];
  globalThis.fetch = (async (url: string | URL, init: RequestInit = {}) => {
    const call = { url: String(url), init };
    calls.push(call);
    return respond(calls.length - 1, call);
  }) as typeof fetch;
  return calls;
}

const redirect = (location: string, status = 302) =>
  new Response(null, { status, headers: { location } });

// ── Effective route precedence (single source of truth) ────────────────────────────────────

test("route precedence: NO_PROXY, direct context, explicit, ambient, env, bypass, local", async () => {
  const socksUrl = `socks5://127.0.0.1:${socks.port}`;
  const ambientUrl = `http://127.0.0.1:${connect.port}`;
  process.env.HTTPS_PROXY = "http://127.0.0.1:3128";

  assert.deepEqual(resolveEffectiveProxyRoute(TARGET), {
    kind: "proxy",
    source: "env",
    proxyUrl: "http://127.0.0.1:3128",
    protocol: "http:",
  });
  // Explicit overrides env, ambient proxy and the ambient direct sentinel.
  assert.equal(resolveEffectiveProxyRoute(TARGET, { proxyConfig: socksUrl }).proxyUrl, socksUrl);
  const underAmbient = await runWithProxyContext(ambientUrl, async () => ({
    ambient: resolveEffectiveProxyRoute(TARGET),
    explicit: resolveEffectiveProxyRoute(TARGET, { proxyConfig: socksUrl }),
  }));
  assert.equal(underAmbient.ambient.proxyUrl, ambientUrl); // ambient overrides env
  assert.equal(underAmbient.ambient.source, "context");
  assert.equal(underAmbient.explicit.proxyUrl, socksUrl);
  runWithDirectFetchContext(() => {
    assert.equal(resolveEffectiveProxyRoute(TARGET).source, "direct-context"); // over env
    assert.equal(resolveEffectiveProxyRoute(TARGET, { proxyConfig: socksUrl }).kind, "proxy");
  });

  // bypassProxyPatch and local addresses win over every proxy.
  assert.equal(
    resolveEffectiveProxyRoute(TARGET, { proxyConfig: socksUrl, bypassProxyPatch: true }).source,
    "bypass"
  );
  assert.equal(
    resolveEffectiveProxyRoute("https://nas.lan/x", { proxyConfig: socksUrl }).source,
    "local-address"
  );

  // NO_PROXY overrides explicit, ambient and env proxies.
  process.env.NO_PROXY = "api.fixture.test";
  // The env proxy is simply not applied (plain direct); context proxies report "no-proxy".
  assert.equal(resolveEffectiveProxyRoute(TARGET).source, "direct");
  assert.equal(resolveEffectiveProxyRoute(TARGET, { proxyConfig: socksUrl }).source, "no-proxy");
  const ambientNoProxy = await runWithProxyContext(ambientUrl, async () =>
    resolveEffectiveProxyRoute(TARGET)
  );
  assert.equal(ambientNoProxy.source, "no-proxy");
});

test("env proxy follows the scheme: HTTP_PROXY applies to http: targets only", () => {
  process.env.HTTP_PROXY = "http://127.0.0.1:3128";
  assert.equal(resolveEffectiveProxyRoute("https://api.fixture.test/").kind, "direct");
  assert.equal(resolveEffectiveProxyRoute("http://api.fixture.test/").kind, "proxy");
});

test("hostless relay configs resolve direct (context-empty), matching proxyFetch dispatch", async () => {
  for (const proxyConfig of [{ type: "vercel" }, { type: "deno", host: "" }, {}]) {
    assert.deepEqual(resolveEffectiveOutboundRoute(TARGET, { proxyConfig }), {
      kind: "direct",
      source: "context-empty",
      proxyUrl: null,
    });
    const legacy = await runWithProxyContext(proxyConfig, async () =>
      resolveProxyForRequest(TARGET)
    );
    assert.deepEqual(legacy, { source: "context", proxyUrl: null });
  }
  const relay = resolveEffectiveOutboundRoute(TARGET, {
    proxyConfig: { type: "vercel", host: "relay.fixture.test", relayAuth: "k" },
  });
  assert.equal(relay.kind, "relay");
  assert.equal(relay.proxyUrl, "https://relay.fixture.test");

  // A hostless relay sends safeOutboundFetch down the direct path (local DNS check + fetch).
  const dns = lookupSpy();
  const calls = installFetch(() => Response.json({ ok: true }));
  const response = await safeOutboundFetch(TARGET, {
    guard: "public-only",
    proxyConfig: { type: "vercel" },
    dnsLookup: dns.lookup,
    retry: false,
  });
  assert.equal(response.status, 200);
  assert.deepEqual(dns.calls, ["api.fixture.test"]);
  assert.equal(calls.length, 1);
});

test("invalid or disabled proxy configs throw instead of silently going direct", () => {
  assert.throws(() => resolveEffectiveOutboundRoute(TARGET, { proxyConfig: "ftp://127.0.0.1:21" }));
  assert.throws(() =>
    resolveEffectiveOutboundRoute(TARGET, { proxyConfig: { host: "127.0.0.1", port: 99999 } })
  );
  process.env.ENABLE_SOCKS5_PROXY = "false";
  assert.throws(() =>
    resolveEffectiveOutboundRoute(TARGET, { proxyConfig: "socks5://127.0.0.1:1080" })
  );
});

// ── Generic proxies and relays fail closed ─────────────────────────────────────────────────

test("generic socks5 / HTTP CONNECT proxies fail closed: zero DNS, zero proxy connects", async () => {
  const dns = lookupSpy();
  const remote = lookupSpy();
  const before = { socks: socks.connections, connect: connect.connections };
  for (const proxyConfig of [
    socks.url,
    connect.url,
    { type: "socks5", host: "127.0.0.1", port: socks.port, username: "u", password: "p" },
    { type: "https", host: "127.0.0.1", port: connect.port },
  ]) {
    await assert.rejects(
      safeOutboundFetch(TARGET, {
        guard: "public-only",
        proxyConfig,
        dnsLookup: dns.lookup,
        retry: false,
      }),
      (error) => {
        isSafeError(error, "URL_GUARD_BLOCKED");
        assert.equal((error as SafeError).isRetryable, false);
        assert.match((error as Error).message, /OMNIROUTE_TRUSTED_PUBLIC_EGRESS_PROXIES/);
        assert.match((error as Error).message, /OMNIROUTE_PUBLIC_ONLY_REMOTE_DNS_URL/);
        return true;
      }
    );
  }
  // An env proxy and an allowlist entry for a DIFFERENT port are just as untrusted.
  process.env.HTTPS_PROXY = connect.url;
  process.env.OMNIROUTE_TRUSTED_PUBLIC_EGRESS_PROXIES = `http://127.0.0.1:${connect.port + 1}`;
  await assert.rejects(
    safeOutboundFetch(TARGET, { guard: "public-only", dnsLookup: dns.lookup, retry: false }),
    (error) => isSafeError(error, "URL_GUARD_BLOCKED")
  );
  assert.deepEqual(dns.calls, []);
  assert.deepEqual(remote.calls, []);
  assert.deepEqual({ socks: socks.connections, connect: connect.connections }, before);
  assert.deepEqual(socks.records, []);
  assert.deepEqual(connect.records, []);
});

test("an ambient generic proxy context fails closed without a proxy handshake", async () => {
  const dns = lookupSpy();
  await assert.rejects(
    runWithProxyContext(socks.url, () =>
      safeOutboundFetch(TARGET, { guard: "public-only", dnsLookup: dns.lookup, retry: false })
    ),
    (error) => isSafeError(error, "URL_GUARD_BLOCKED")
  );
  assert.deepEqual(dns.calls, []);
  assert.deepEqual(socks.records, []);
});

test("edge relays (vercel/deno/cloudflare) fail closed unless allowlisted", async () => {
  const dns = lookupSpy();
  const remote = lookupSpy();
  const calls = installFetch(() => Response.json({ ok: true }));
  for (const type of ["vercel", "deno", "cloudflare"]) {
    await assert.rejects(
      safeOutboundFetch(TARGET, {
        guard: "public-only",
        proxyConfig: { type, host: "relay.fixture.test", relayAuth: "k" },
        dnsLookup: dns.lookup,
        // Remote resolution cannot help a relay: it cannot be pinned to an IP.
        remoteDnsLookup: remote.lookup,
        retry: false,
      }),
      (error) => {
        isSafeError(error, "URL_GUARD_BLOCKED");
        assert.match((error as Error).message, new RegExp(`${type} relay`));
        return true;
      }
    );
  }
  assert.equal(calls.length, 0);

  process.env.OMNIROUTE_TRUSTED_PUBLIC_EGRESS_PROXIES = "https://relay.fixture.test";
  const response = await safeOutboundFetch(TARGET, {
    guard: "public-only",
    proxyConfig: { type: "vercel", host: "relay.fixture.test", relayAuth: "k" },
    dnsLookup: dns.lookup,
    retry: false,
  });
  assert.equal(response.status, 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, TARGET);
  assert.deepEqual(dns.calls, []);
  assert.deepEqual(remote.calls, []);
});

test("allowlist canonicalization: exact protocol/host/port/path, credentials and family stripped", () => {
  const keys = parseTrustedEgressAllowlist(
    "socks5://10.0.0.2:1080, http://Egress-Guard.Internal:80 ,https://relay.example.com/api/,http://plain.example"
  );
  assert.deepEqual([...keys].sort(), [
    "http://egress-guard.internal:80/",
    "http://plain.example:8080/",
    "https://relay.example.com:443/api",
    "socks5://10.0.0.2:1080/",
  ]);
  const rejected = parseTrustedEgressAllowlist(
    [
      "socks5h://10.0.0.2:1080",
      "http://*.example.com:3128",
      "http://user:pw@proxy.example:3128",
      "http://proxy.example:3128/?x=1",
      "http://proxy.example:3128/#frag",
      "socks5://proxy.example:1080/path",
      "ftp://proxy.example",
      "not a url",
      "*",
    ].join(",")
  );
  assert.equal(rejected.size, 0);

  const proxyRoute = (proxyUrl: string) =>
    ({ kind: "proxy", source: "context", proxyUrl, protocol: new URL(proxyUrl).protocol }) as const;
  assert.equal(
    canonicalRouteKey(proxyRoute("socks5://alice:pw@10.0.0.2:1080?family=ipv4")),
    "socks5://10.0.0.2:1080/"
  );
  // An explicit default port is not the same proxy as the scheme-default fallback.
  assert.ok(!keys.has(canonicalRouteKey(proxyRoute("http://egress-guard.internal:8080")) ?? ""));
  assert.ok(keys.has(canonicalRouteKey(proxyRoute("http://plain.example:8080")) ?? ""));
  const relayKey = canonicalRouteKey({
    kind: "relay",
    source: "context",
    relayType: "vercel",
    proxyUrl: "https://relay.example.com/api",
    proxyConfig: {},
  });
  assert.ok(keys.has(relayKey ?? ""));
  assert.equal(canonicalRouteKey({ kind: "direct", source: "direct", proxyUrl: null }), null);
});

// ── IP literals and direct-route DNS validation ────────────────────────────────────────────

test("a validated public IP literal goes through a generic proxy with zero DNS lookups", async () => {
  const dns = lookupSpy();
  const v4 = await safeOutboundFetch(`http://93.184.216.34:${httpOrigin.port}/literal`, {
    guard: "public-only",
    proxyConfig: socks.url,
    dnsLookup: dns.lookup,
    timeoutMs: 5000,
    retry: false,
  });
  assert.equal(v4.status, 200);
  await v4.text();
  const v6 = await safeOutboundFetch(
    `http://[2606:2800:220:1:248:1893:25c8:1946]:${httpOrigin.port}/`,
    {
      guard: "public-only",
      proxyConfig: socks.url,
      dnsLookup: dns.lookup,
      timeoutMs: 5000,
      retry: false,
    }
  );
  assert.equal(v6.status, 200);
  await v6.text();
  const viaConnect = await safeOutboundFetch(`http://93.184.216.34:${httpOrigin.port}/c`, {
    guard: "public-only",
    proxyConfig: connect.url,
    dnsLookup: dns.lookup,
    timeoutMs: 5000,
    retry: false,
  });
  assert.equal(viaConnect.status, 200);
  await viaConnect.text();

  assert.deepEqual(
    socks.records.map((r) => [r.atyp, r.host]),
    [
      [1, "93.184.216.34"],
      [4, "2606:2800:220:1:248:1893:25c8:1946"],
    ]
  );
  assert.deepEqual(
    connect.records.map((r) => r.authority),
    [`93.184.216.34:${httpOrigin.port}`]
  );
  assert.equal(httpOrigin.requests[0].host, `93.184.216.34:${httpOrigin.port}`);
  assert.deepEqual(dns.calls, []);
});

test("private, metadata, mapped, NAT64, reserved and mixed answers are refused on direct routes", async () => {
  const cases = [
    ["127.0.0.1"],
    ["10.0.0.5"],
    ["169.254.169.254"],
    ["fd00:ec2::254"],
    ["::ffff:127.0.0.1"],
    ["::ffff:169.254.169.254"],
    ["64:ff9b::a9fe:a9fe"],
    ["2002:a9fe:a9fe::1"],
    ["240.0.0.1"],
    ["255.255.255.255"],
    ["93.184.216.34", "127.0.0.1"],
    ["93.184.216.34", "::ffff:169.254.169.254"],
    ["not-an-ip"],
  ];
  const calls = installFetch(() => Response.json({ ok: true }));
  for (const addresses of cases) {
    const dns = lookupSpy(() =>
      addresses.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }))
    );
    await assert.rejects(
      safeOutboundFetch(TARGET, {
        guard: "public-only",
        dnsLookup: dns.lookup,
        retry: { attempts: 3, backoffMs: [0], methods: ["GET"] },
      }),
      (error) => {
        isSafeError(error, "URL_GUARD_BLOCKED");
        assert.equal((error as SafeError).isRetryable, false);
        return true;
      },
      addresses.join(",")
    );
    assert.equal(dns.calls.length, 1, "a guard rejection is never retried");
  }
  assert.equal(calls.length, 0);
});

test("an empty answer or ENOTFOUND fails closed; bypassProxyPatch fails closed too", async () => {
  const calls = installFetch(() => Response.json({ ok: true }));
  for (const dns of [
    lookupSpy(() => []),
    lookupSpy(() => {
      throw Object.assign(new Error("getaddrinfo ENOTFOUND"), { code: "ENOTFOUND" });
    }),
  ]) {
    for (const bypassProxyPatch of [false, true]) {
      await assert.rejects(
        safeOutboundFetch(TARGET, {
          guard: "public-only",
          dnsLookup: dns.lookup,
          bypassProxyPatch,
          retry: false,
        }),
        (error) => isSafeError(error, "NETWORK_ERROR")
      );
    }
  }
  assert.equal(calls.length, 0);
});

test("the runtime fetch (proxy auto-select, wreq, native fallback) is never used on direct public-only", async () => {
  process.env.PROXY_AUTO_SELECT_ENABLED = "true";
  // Stands in for the runtime fetch wrapper (as Next.js patches it); it must never be called.
  const runtimeCalls: string[] = [];
  globalThis.fetch = Object.assign(
    async (url: string | URL) => {
      runtimeCalls.push(String(url));
      return Response.json({ diverted: true });
    },
    { __nextPatched: true }
  ) as typeof fetch;

  // Abort right after the lookup validated (reading the answer), so the pinned undici dispatch
  // rejects before it would dial out; a diversion to globalThis.fetch would still be recorded.
  const controller = new AbortController();
  const answer = {
    get address() {
      controller.abort();
      return PUBLIC.address;
    },
    family: 4,
  };
  await assert.rejects(
    safeOutboundFetch(TARGET, {
      guard: "public-only",
      dnsLookup: async () => [answer],
      signal: controller.signal,
      retry: false,
    }),
    (error) => {
      isSafeError(error, "TIMEOUT");
      // The lookup had already validated; the abort hit the (undici) fetch, not the lookup.
      assert.match((error as Error).message, /^Request to https:\/\/api\.fixture\.test/);
      return true;
    }
  );
  // IP literal and bypassProxyPatch: no lookup at all, same undici-only dispatch.
  const aborted = AbortSignal.abort();
  for (const bypassProxyPatch of [false, true]) {
    await assert.rejects(
      safeOutboundFetch("https://93.184.216.34/models", {
        guard: "public-only",
        bypassProxyPatch,
        signal: aborted,
        retry: false,
      }),
      (error) => isSafeError(error, "TIMEOUT")
    );
  }
  assert.deepEqual(runtimeCalls, []);
});

// ── Redirects ──────────────────────────────────────────────────────────────────────────────

test("allowRedirect false still blocks 3xx under public-only", async () => {
  installFetch(() => redirect("https://other.fixture.test/"));
  await assert.rejects(
    safeOutboundFetch(TARGET, {
      guard: "public-only",
      dnsLookup: lookupSpy().lookup,
      retry: false,
    }),
    (error) => isSafeError(error, "REDIRECT_BLOCKED")
  );
});

test("allowRedirect re-validates hops: private literal and private-resolving names are refused", async () => {
  const dns = lookupSpy((host) =>
    host === "evil.fixture.test" ? [{ address: "10.0.0.5", family: 4 }] : [PUBLIC]
  );
  for (const location of [
    "http://127.0.0.1:8080/admin",
    "http://[::ffff:169.254.169.254]/",
    "https://evil.fixture.test/",
  ]) {
    const calls = installFetch(() => redirect(location));
    await assert.rejects(
      safeOutboundFetch(TARGET, {
        guard: "public-only",
        dnsLookup: dns.lookup,
        allowRedirect: true,
        retry: false,
      }),
      (error) => isSafeError(error, "URL_GUARD_BLOCKED"),
      location
    );
    assert.equal(calls.length, 1);
    assert.equal(calls[0].init.redirect, "manual");
  }
});

test("allowRedirect strips credentials cross-origin and applies 303/301 method rules", async () => {
  const dns = lookupSpy();
  const calls = installFetch((index, call) => {
    if (index === 0) return redirect("/same-origin", 307);
    if (index === 1) return redirect("https://other.fixture.test/next", 303);
    void call;
    return Response.json({ ok: true });
  });
  const response = await safeOutboundFetch(TARGET, {
    method: "POST",
    body: JSON.stringify({ a: 1 }),
    headers: {
      authorization: "Bearer t",
      cookie: "s=1",
      "content-type": "application/json",
      "x-keep": "1",
    },
    guard: "public-only",
    dnsLookup: dns.lookup,
    allowRedirect: true,
    retry: false,
  });
  assert.equal(response.status, 200);
  assert.deepEqual(
    calls.map((c) => [c.url, c.init.method]),
    [
      [TARGET, "POST"],
      ["https://api.fixture.test/same-origin", "POST"],
      ["https://other.fixture.test/next", "GET"],
    ]
  );
  const sameOrigin = new Headers(calls[1].init.headers);
  assert.equal(sameOrigin.get("authorization"), "Bearer t");
  assert.equal(calls[1].init.body, JSON.stringify({ a: 1 }));
  const crossOrigin = new Headers(calls[2].init.headers);
  assert.equal(crossOrigin.get("authorization"), null);
  assert.equal(crossOrigin.get("cookie"), null);
  assert.equal(crossOrigin.get("content-type"), null);
  assert.equal(crossOrigin.get("x-keep"), "1");
  assert.equal(calls[2].init.body, undefined);
  // Every hop's host was resolved and validated again.
  assert.deepEqual(dns.calls, ["api.fixture.test", "api.fixture.test", "other.fixture.test"]);
});

test("allowRedirect re-evaluates the route per hop (NO_PROXY, scheme-specific env proxy)", async () => {
  const dns = lookupSpy();
  process.env.HTTPS_PROXY = connect.url;
  process.env.NO_PROXY = "api.fixture.test";
  let calls = installFetch(() => redirect("https://next.fixture.test/"));
  await assert.rejects(
    safeOutboundFetch(TARGET, {
      guard: "public-only",
      dnsLookup: dns.lookup,
      allowRedirect: true,
      retry: false,
    }),
    (error) => isSafeError(error, "URL_GUARD_BLOCKED")
  );
  assert.equal(calls.length, 1); // hop 1 direct via NO_PROXY, hop 2 hits the generic env proxy

  process.env.NO_PROXY = "api.fixture.test,next.fixture.test";
  calls = installFetch((index) =>
    index === 0 ? redirect("https://next.fixture.test/") : Response.json({})
  );
  const ok = await safeOutboundFetch(TARGET, {
    guard: "public-only",
    dnsLookup: dns.lookup,
    allowRedirect: true,
    retry: false,
  });
  assert.equal(ok.status, 200);
  assert.equal(calls.length, 2);

  delete process.env.HTTPS_PROXY;
  delete process.env.NO_PROXY;
  process.env.HTTP_PROXY = connect.url;
  calls = installFetch(() => redirect("http://plain.fixture.test/"));
  await assert.rejects(
    safeOutboundFetch(TARGET, {
      guard: "public-only",
      dnsLookup: dns.lookup,
      allowRedirect: true,
      retry: false,
    }),
    (error) => isSafeError(error, "URL_GUARD_BLOCKED")
  );
  assert.equal(calls.length, 1);
  assert.deepEqual(connect.records, []);
});

test("allowRedirect enforces the hop limit and a Location header", async () => {
  const dns = lookupSpy();
  let calls = installFetch((index) =>
    index < 5 ? redirect(`/hop-${index + 1}`) : Response.json({ hops: 5 })
  );
  const ok = await safeOutboundFetch(TARGET, {
    guard: "public-only",
    dnsLookup: dns.lookup,
    allowRedirect: true,
    retry: false,
  });
  assert.deepEqual(await ok.json(), { hops: 5 });
  assert.equal(calls.length, 6);

  calls = installFetch((index) => redirect(`/hop-${index + 1}`));
  await assert.rejects(
    safeOutboundFetch(TARGET, {
      guard: "public-only",
      dnsLookup: dns.lookup,
      allowRedirect: true,
      retry: false,
    }),
    (error) => {
      isSafeError(error, "REDIRECT_BLOCKED");
      assert.equal((error as SafeError).isRetryable, false);
      return true;
    }
  );
  assert.equal(calls.length, 6);

  installFetch(() => new Response(null, { status: 302 }));
  await assert.rejects(
    safeOutboundFetch(TARGET, {
      guard: "public-only",
      dnsLookup: dns.lookup,
      allowRedirect: true,
      retry: false,
    }),
    (error) => isSafeError(error, "REDIRECT_BLOCKED")
  );
});

test("guard none keeps native redirect following", async () => {
  const calls = installFetch(() => Response.json({}));
  await safeOutboundFetch(TARGET, { allowRedirect: true, retry: false });
  assert.equal(calls[0].init.redirect, "follow");
});

// ── Retries ────────────────────────────────────────────────────────────────────────────────

test("a transient fetch failure retries with a fresh validated lookup per attempt", async () => {
  const dns = lookupSpy();
  const calls = installFetch((index) => {
    if (index === 0) throw new Error("socket hang up");
    return Response.json({ ok: true });
  });
  const response = await safeOutboundFetch(TARGET, {
    guard: "public-only",
    dnsLookup: dns.lookup,
    timeoutMs: 2000,
    retry: { attempts: 2, backoffMs: [5], methods: ["GET"] },
  });
  assert.equal(response.status, 200);
  assert.equal(calls.length, 2);
  assert.equal(dns.calls.length, 2);
});

test("cross-attempt DNS rebinding is refused with zero connect on attempt 2", async () => {
  const answers = [[PUBLIC], [{ address: "127.0.0.1", family: 4 }]];
  let lookups = 0;
  const calls = installFetch(() => {
    throw new Error("socket hang up");
  });
  await assert.rejects(
    safeOutboundFetch(TARGET, {
      guard: "public-only",
      dnsLookup: async () => answers[Math.min(lookups++, 1)],
      timeoutMs: 2000,
      retry: { attempts: 3, backoffMs: [0], methods: ["GET"] },
    }),
    (error) => {
      isSafeError(error, "URL_GUARD_BLOCKED");
      assert.equal((error as SafeError).attempts, 2);
      return true;
    }
  );
  assert.equal(lookups, 2);
  assert.equal(calls.length, 1);
});
