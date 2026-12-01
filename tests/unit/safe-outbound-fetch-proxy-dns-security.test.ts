/**
 * Proxy-aware `public-only` DNS security, end to end against LOCAL synthetic fixtures: a SOCKS5
 * proxy and an HTTP CONNECT proxy that record exactly what they were asked to connect to, and
 * an HTTPS origin (also an RFC 8484 DoH server) whose certificate chains to an ephemeral
 * OpenSSL CA installed with `tls.setDefaultCACertificates` — certificate verification stays ON.
 * The `*.fixture.test` names do not exist in real DNS and every proxied destination is
 * tunnelled to 127.0.0.1, so nothing here touches the network or needs a secret.
 *
 * Route-precedence, generic-proxy fail-closed, redirect and retry cases live in
 * safe-outbound-fetch-proxy-route-edge-cases.test.ts.
 */
import test, { after, afterEach, before } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import tls from "node:tls";
import { fetch as undiciFetch } from "undici";
import {
  clearProxyEnv,
  createTestPki,
  PROXY_ENV_NAMES,
  snapshotEnv,
  startConnectProxy,
  startHttpsFixture,
  startSocks5Proxy,
  type ConnectFixture,
  type HttpsFixture,
  type SocksFixture,
} from "./_helpers/proxyDnsFixtures.ts";

const { SafeOutboundFetchError, safeOutboundFetch } =
  await import("../../src/shared/network/safeOutboundFetch.ts");
const { createPinnedDirectDispatcher } = await import("../../src/shared/network/dnsPinnedFetch.ts");
const { clearDispatcherCache } = await import("../../open-sse/utils/proxyDispatcher.ts");

type SafeError = InstanceType<typeof SafeOutboundFetchError>;
type Answer = { address: string; family: number };

const ORIGINAL_DEFAULT_CAS = tls.getCACertificates("default");
const originalFetch = globalThis.fetch;
const restoreEnv = snapshotEnv(PROXY_ENV_NAMES);
const pki = createTestPki();

const PUBLIC_V4 = "93.184.216.34";
const PUBLIC_V6 = "2606:2800:220:1:248:1893:25c8:1946";

let origin: HttpsFixture;
let wrongOrigin: HttpsFixture;
let socks: SocksFixture;
let authSocks: SocksFixture;
let stalledSocks: SocksFixture;
let connect: ConnectFixture;

before(async () => {
  tls.setDefaultCACertificates([pki.caPem]);
  clearProxyEnv();
  origin = await startHttpsFixture(pki.leaf);
  wrongOrigin = await startHttpsFixture(pki.wrongLeaf);
  socks = await startSocks5Proxy();
  authSocks = await startSocks5Proxy({ auth: { user: "alice", pass: "s3cr3t-pass" } });
  stalledSocks = await startSocks5Proxy({ stall: "request" });
  connect = await startConnectProxy();
});

afterEach(() => {
  clearProxyEnv();
  globalThis.fetch = originalFetch;
  clearDispatcherCache();
  for (const fixture of [origin, wrongOrigin]) {
    fixture.requests.length = 0;
    fixture.dohQueries.length = 0;
    fixture.dohMode = "ok";
    fixture.dohRecords = {};
    fixture.routes.clear();
  }
  for (const proxy of [socks, authSocks, stalledSocks]) proxy.records.length = 0;
  connect.records.length = 0;
  connect.refuseWith = null;
});

after(async () => {
  clearDispatcherCache();
  await Promise.all(
    [origin, wrongOrigin, socks, authSocks, stalledSocks, connect].map((f) => f.close())
  );
  tls.setDefaultCACertificates(ORIGINAL_DEFAULT_CAS);
  restoreEnv();
});

/** A local resolver that must never be consulted on a proxied route. */
function localDnsSpy() {
  const calls: string[] = [];
  const lookup = async (host: string): Promise<Answer[]> => {
    calls.push(host);
    throw Object.assign(new Error("local DNS must not be used"), { code: "ENOTFOUND" });
  };
  return { calls, lookup };
}

const originUrl = (fixture: HttpsFixture, path = "/models") =>
  `https://origin.fixture.test:${fixture.port}${path}`;
const dohUrl = () => `https://doh.fixture.test:${origin.port}/dns-query`;

function isSafeError(error: unknown, code: string): boolean {
  assert.ok(error instanceof SafeOutboundFetchError, `expected SafeOutboundFetchError: ${error}`);
  assert.equal((error as SafeError).code, code, (error as Error).message);
  return true;
}

/** Destination (non-DoH) records a proxy received. */
const destinations = (records: Array<{ host: string }>) =>
  records.filter((record) => !record.host.startsWith("doh.fixture.test"));

const connectDestinations = (fixture: ConnectFixture) =>
  fixture.records.filter((record) => !record.authority.startsWith("doh.fixture.test"));

// ── Operator-trusted proxies ───────────────────────────────────────────────────────────────

test("trusted socks5: hostname reaches the proxy as ATYP=0x03 with Host/SNI/cert intact", async () => {
  process.env.OMNIROUTE_TRUSTED_PUBLIC_EGRESS_PROXIES = socks.url;
  const dns = localDnsSpy();

  const response = await safeOutboundFetch(originUrl(origin), {
    guard: "public-only",
    proxyConfig: socks.url,
    dnsLookup: dns.lookup,
    timeoutMs: 5000,
    retry: false,
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, path: "/models" });

  assert.deepEqual(socks.records, [{ atyp: 3, host: "origin.fixture.test", port: origin.port }]);
  assert.equal(origin.requests[0].host, `origin.fixture.test:${origin.port}`);
  assert.equal(origin.requests[0].servername, "origin.fixture.test");
  assert.deepEqual(dns.calls, []);

  // Same route, certificate for another name: TLS verification still rejects it.
  await assert.rejects(
    safeOutboundFetch(originUrl(wrongOrigin), {
      guard: "public-only",
      proxyConfig: socks.url,
      dnsLookup: dns.lookup,
      timeoutMs: 5000,
      retry: false,
    }),
    (error) => isSafeError(error, "NETWORK_ERROR")
  );
  // The tunnel was established (by name); the TLS handshake is what refused it.
  assert.deepEqual(socks.records[1], {
    atyp: 3,
    host: "origin.fixture.test",
    port: wrongOrigin.port,
  });
  assert.equal(wrongOrigin.requests.length, 0);
  assert.deepEqual(dns.calls, []);
});

test("trusted HTTP CONNECT: proxy sees CONNECT host:port, origin sees Host/SNI, cert enforced", async () => {
  process.env.OMNIROUTE_TRUSTED_PUBLIC_EGRESS_PROXIES = connect.url;
  const dns = localDnsSpy();

  const response = await safeOutboundFetch(originUrl(origin), {
    guard: "public-only",
    proxyConfig: { type: "http", host: "127.0.0.1", port: connect.port },
    dnsLookup: dns.lookup,
    timeoutMs: 5000,
    retry: false,
  });
  assert.equal(response.status, 200);
  await response.text();
  assert.deepEqual(
    connect.records.map((record) => record.authority),
    [`origin.fixture.test:${origin.port}`]
  );
  assert.equal(origin.requests[0].host, `origin.fixture.test:${origin.port}`);
  assert.equal(origin.requests[0].servername, "origin.fixture.test");

  await assert.rejects(
    safeOutboundFetch(originUrl(wrongOrigin), {
      guard: "public-only",
      proxyConfig: connect.url,
      dnsLookup: dns.lookup,
      timeoutMs: 5000,
      retry: false,
    }),
    (error) => isSafeError(error, "NETWORK_ERROR")
  );
  assert.equal(connect.records[1].authority, `origin.fixture.test:${wrongOrigin.port}`);
  assert.equal(wrongOrigin.requests.length, 0);
  assert.deepEqual(dns.calls, []);
});

// ── Trusted remote DNS (DoH through the proxy) + validated IP pinning ──────────────────────

test("DoH over socks5 pins IPv4 (ATYP=0x01) and IPv6 (ATYP=0x04); the DoH query itself was proxied", async () => {
  process.env.OMNIROUTE_PUBLIC_ONLY_REMOTE_DNS_URL = dohUrl();
  const dns = localDnsSpy();

  origin.dohRecords = { "origin.fixture.test": { A: [PUBLIC_V4] } };
  const v4 = await safeOutboundFetch(originUrl(origin, "/v4"), {
    guard: "public-only",
    proxyConfig: socks.url,
    dnsLookup: dns.lookup,
    timeoutMs: 5000,
    retry: false,
  });
  assert.equal(v4.status, 200);
  assert.deepEqual(await v4.json(), { ok: true, path: "/v4" });

  // The DoH request went to the proxy as a name (it resolves doh.fixture.test, not us)...
  assert.ok(
    socks.records.some(
      (r) => r.atyp === 3 && r.host === "doh.fixture.test" && r.port === origin.port
    )
  );
  // ...and the destination connect carried the validated IP, never the hostname.
  assert.deepEqual(destinations(socks.records), [{ atyp: 1, host: PUBLIC_V4, port: origin.port }]);
  assert.ok(!socks.records.some((record) => record.host === "origin.fixture.test"));
  assert.deepEqual(
    origin.dohQueries.map((q) => q.qtype).sort((a, b) => a - b),
    [1, 28]
  );
  for (const query of origin.dohQueries) {
    assert.equal(query.name, "origin.fixture.test");
    assert.equal(query.servername, "doh.fixture.test");
    assert.equal(query.contentType, "application/dns-message");
    assert.equal(query.accept, "application/dns-message");
  }
  assert.equal(origin.requests[0].host, `origin.fixture.test:${origin.port}`);
  assert.equal(origin.requests[0].servername, "origin.fixture.test");

  socks.records.length = 0;
  origin.dohRecords = { "origin.fixture.test": { AAAA: [PUBLIC_V6] } };
  const v6 = await safeOutboundFetch(originUrl(origin, "/v6"), {
    guard: "public-only",
    proxyConfig: socks.url,
    dnsLookup: dns.lookup,
    timeoutMs: 5000,
    retry: false,
  });
  assert.equal(v6.status, 200);
  await v6.text();
  assert.deepEqual(destinations(socks.records), [{ atyp: 4, host: PUBLIC_V6, port: origin.port }]);
  assert.equal(origin.requests[1].servername, "origin.fixture.test");
  assert.deepEqual(dns.calls, []);
});

test("DoH over HTTP CONNECT pins CONNECT <ipv4>:port and CONNECT [<ipv6>]:port", async () => {
  process.env.OMNIROUTE_PUBLIC_ONLY_REMOTE_DNS_URL = dohUrl();
  const dns = localDnsSpy();

  origin.dohRecords = {
    "origin.fixture.test": { CNAME: "edge.fixture.test" },
    "edge.fixture.test": { A: [PUBLIC_V4] },
  };
  const v4 = await safeOutboundFetch(originUrl(origin, "/connect-v4"), {
    guard: "public-only",
    proxyConfig: connect.url,
    dnsLookup: dns.lookup,
    timeoutMs: 5000,
    retry: false,
  });
  assert.equal(v4.status, 200);
  await v4.text();
  assert.ok(connect.records.some((r) => r.authority === `doh.fixture.test:${origin.port}`));
  const pinned = connectDestinations(connect);
  assert.deepEqual(
    pinned.map((r) => r.authority),
    [`${PUBLIC_V4}:${origin.port}`]
  );
  assert.equal(pinned[0].headers.host, `${PUBLIC_V4}:${origin.port}`);
  assert.equal(origin.requests[0].host, `origin.fixture.test:${origin.port}`);
  assert.equal(origin.requests[0].servername, "origin.fixture.test");

  connect.records.length = 0;
  origin.dohRecords = { "origin.fixture.test": { AAAA: [PUBLIC_V6] } };
  const v6 = await safeOutboundFetch(originUrl(origin, "/connect-v6"), {
    guard: "public-only",
    proxyConfig: connect.url,
    dnsLookup: dns.lookup,
    timeoutMs: 5000,
    retry: false,
  });
  assert.equal(v6.status, 200);
  await v6.text();
  assert.deepEqual(
    connectDestinations(connect).map((r) => r.authority),
    [`[${PUBLIC_V6}]:${origin.port}`]
  );
  assert.deepEqual(dns.calls, []);
});

test("remoteDnsLookup seam pins over socks5 and CONNECT; a mismatched certificate still fails", async () => {
  const dns = localDnsSpy();
  const remoteCalls: string[] = [];
  const remoteDnsLookup = async (host: string): Promise<Answer[]> => {
    remoteCalls.push(host);
    return [{ address: PUBLIC_V4, family: 4 }];
  };

  for (const proxyConfig of [socks.url, connect.url]) {
    const ok = await safeOutboundFetch(originUrl(origin, "/seam"), {
      guard: "public-only",
      proxyConfig,
      dnsLookup: dns.lookup,
      remoteDnsLookup,
      timeoutMs: 5000,
      retry: false,
    });
    assert.equal(ok.status, 200);
    await ok.text();

    await assert.rejects(
      safeOutboundFetch(originUrl(wrongOrigin, "/seam"), {
        guard: "public-only",
        proxyConfig,
        dnsLookup: dns.lookup,
        remoteDnsLookup,
        timeoutMs: 5000,
        retry: false,
      }),
      (error) => {
        isSafeError(error, "NETWORK_ERROR");
        // The tunnel reached the pinned IP; TLS then verified the ORIGINAL hostname and failed.
        assert.match((error as Error).message, /does not match certificate's altnames/);
        return true;
      }
    );
  }
  assert.deepEqual(
    destinations(socks.records).map((r) => [r.atyp, r.host]),
    [
      [1, PUBLIC_V4],
      [1, PUBLIC_V4],
    ]
  );
  assert.deepEqual(
    connect.records.map((r) => r.authority),
    [`${PUBLIC_V4}:${origin.port}`, `${PUBLIC_V4}:${wrongOrigin.port}`]
  );
  assert.equal(origin.requests.length, 2);
  assert.ok(origin.requests.every((r) => r.servername === "origin.fixture.test"));
  assert.equal(wrongOrigin.requests.length, 0);
  assert.equal(remoteCalls.length, 4);
  assert.deepEqual(dns.calls, []);
});

test("pinned socks5 forwards proxy credentials; CONNECT sends Proxy-Authorization", async () => {
  const remoteDnsLookup = async (): Promise<Answer[]> => [{ address: PUBLIC_V4, family: 4 }];
  const viaSocks = await safeOutboundFetch(originUrl(origin, "/auth"), {
    guard: "public-only",
    proxyConfig: {
      type: "socks5",
      host: "127.0.0.1",
      port: authSocks.port,
      username: "alice",
      password: "s3cr3t-pass",
    },
    remoteDnsLookup,
    timeoutMs: 5000,
    retry: false,
  });
  assert.equal(viaSocks.status, 200);
  await viaSocks.text();
  assert.deepEqual(authSocks.records, [
    { atyp: 1, host: PUBLIC_V4, port: origin.port, user: "alice" },
  ]);

  const viaConnect = await safeOutboundFetch(originUrl(origin, "/auth"), {
    guard: "public-only",
    proxyConfig: `http://bob:hunter2-pw@127.0.0.1:${connect.port}`,
    remoteDnsLookup,
    timeoutMs: 5000,
    retry: false,
  });
  assert.equal(viaConnect.status, 200);
  await viaConnect.text();
  assert.equal(
    connect.records[0].headers["proxy-authorization"],
    `Basic ${Buffer.from("bob:hunter2-pw").toString("base64")}`
  );
});

test("proxy credentials never appear in errors; an unreachable pinned proxy is not retried", async () => {
  const closed = net.createServer();
  await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", () => resolve()));
  const deadPort = (closed.address() as net.AddressInfo).port;
  await new Promise<void>((resolve) => closed.close(() => resolve()));

  let lookups = 0;
  for (const scheme of ["socks5", "http"]) {
    await assert.rejects(
      safeOutboundFetch(originUrl(origin), {
        guard: "public-only",
        proxyConfig: `${scheme}://alice:s3cr3t-pass@127.0.0.1:${deadPort}`,
        remoteDnsLookup: async () => {
          lookups += 1;
          return [{ address: PUBLIC_V4, family: 4 }];
        },
        timeoutMs: 5000,
        retry: { attempts: 3, backoffMs: [0], methods: ["GET"] },
      }),
      (error) => {
        isSafeError(error, "NETWORK_ERROR");
        const text = `${(error as Error).message} ${String((error as Error & { cause?: unknown }).cause)}`;
        assert.ok(!text.includes("s3cr3t-pass"), text);
        assert.ok(!text.includes("alice:"), text);
        assert.equal((error as SafeError).isRetryable, false);
        return true;
      }
    );
  }
  assert.equal(lookups, 2);
});

test("a slowly streamed body survives the non-blocking close of the pinned dispatcher", async () => {
  origin.routes.set("/stream", (_req, res) => {
    res.writeHead(200, { "content-type": "text/plain" });
    res.write("first,");
    setTimeout(() => res.end("second"), 150);
  });
  const remoteDnsLookup = async (): Promise<Answer[]> => [{ address: PUBLIC_V4, family: 4 }];
  for (const proxyConfig of [socks.url, connect.url]) {
    const response = await safeOutboundFetch(originUrl(origin, "/stream"), {
      guard: "public-only",
      proxyConfig,
      remoteDnsLookup,
      timeoutMs: 5000,
      retry: false,
    });
    assert.equal(response.status, 200);
    assert.equal(await response.text(), "first,second");
  }
});

// ── Fail-closed remote DNS ─────────────────────────────────────────────────────────────────

test("DoH failures fail closed with zero destination connects", async () => {
  process.env.OMNIROUTE_PUBLIC_ONLY_REMOTE_DNS_URL = dohUrl();
  const dns = localDnsSpy();
  const reasons: Record<string, RegExp> = {
    nxdomain: /NXDOMAIN/,
    servfail: /SERVFAIL/,
    truncated: /truncated \(TC=1\)/,
    http500: /HTTP 500/,
    malformed: /compression loop/,
    "wrong-type": /non-DNS content type/,
    "wrong-id": /id mismatch/,
  };
  const modes = Object.keys(reasons);
  for (const mode of modes) {
    origin.dohMode = mode as HttpsFixture["dohMode"];
    origin.dohRecords = { "origin.fixture.test": { A: [PUBLIC_V4] } };
    for (const proxyConfig of [socks.url, connect.url]) {
      await assert.rejects(
        safeOutboundFetch(originUrl(origin), {
          guard: "public-only",
          proxyConfig,
          dnsLookup: dns.lookup,
          timeoutMs: 5000,
          retry: false,
        }),
        (error) => {
          isSafeError(error, "NETWORK_ERROR");
          assert.match((error as Error).message, reasons[mode]);
          // Only SERVFAIL is a transient resolver failure worth a retry.
          assert.equal((error as SafeError).isRetryable, mode === "servfail");
          return true;
        }
      );
    }
  }
  // NOERROR with no A/AAAA answers at all.
  origin.dohMode = "ok";
  origin.dohRecords = {};
  await assert.rejects(
    safeOutboundFetch(originUrl(origin), {
      guard: "public-only",
      proxyConfig: socks.url,
      dnsLookup: dns.lookup,
      timeoutMs: 5000,
      retry: false,
    }),
    (error) => isSafeError(error, "NETWORK_ERROR")
  );

  assert.ok(origin.dohQueries.length >= modes.length * 2);
  assert.deepEqual(destinations(socks.records), []);
  assert.deepEqual(connectDestinations(connect), []);
  assert.equal(origin.requests.length, 0);
  assert.deepEqual(dns.calls, []);
});

test("an unsafe OMNIROUTE_PUBLIC_ONLY_REMOTE_DNS_URL is rejected before proxy traffic", async () => {
  const dns = localDnsSpy();
  for (const value of [
    `http://doh.fixture.test:${origin.port}/dns-query`,
    `https://127.0.0.1:${origin.port}/dns-query`,
    "https://169.254.169.254/dns-query",
    "https://user:pw@doh.fixture.test/dns-query",
    "not a url",
  ]) {
    process.env.OMNIROUTE_PUBLIC_ONLY_REMOTE_DNS_URL = value;
    await assert.rejects(
      safeOutboundFetch(originUrl(origin), {
        guard: "public-only",
        proxyConfig: socks.url,
        dnsLookup: dns.lookup,
        timeoutMs: 5000,
        retry: false,
      }),
      (error) => isSafeError(error, "URL_GUARD_BLOCKED")
    );
  }
  assert.deepEqual(socks.records, []);
  assert.equal(origin.dohQueries.length, 0);
  assert.deepEqual(dns.calls, []);
});

test("private, metadata, mapped, NAT64, reserved and mixed DoH answers are refused", async () => {
  process.env.OMNIROUTE_PUBLIC_ONLY_REMOTE_DNS_URL = dohUrl();
  const cases: Array<{ A?: string[]; AAAA?: string[] }> = [
    { A: ["127.0.0.1"] },
    { A: ["10.0.0.5"] },
    { A: ["169.254.169.254"] },
    { A: ["240.0.0.1"] },
    { AAAA: ["fd00:ec2::254"] },
    { AAAA: ["::ffff:7f00:1"] },
    { AAAA: ["::ffff:a9fe:a9fe"] },
    { AAAA: ["64:ff9b::a9fe:a9fe"] },
    { AAAA: ["2002:a9fe:a9fe::1"] },
    { A: [PUBLIC_V4, "127.0.0.1"] },
    { A: [PUBLIC_V4], AAAA: ["::ffff:a9fe:a9fe"] },
  ];
  for (const records of cases) {
    origin.dohRecords = { "origin.fixture.test": records };
    await assert.rejects(
      safeOutboundFetch(originUrl(origin), {
        guard: "public-only",
        proxyConfig: socks.url,
        timeoutMs: 5000,
        retry: { attempts: 3, backoffMs: [0], methods: ["GET"] },
      }),
      (error) => {
        isSafeError(error, "URL_GUARD_BLOCKED");
        assert.equal((error as SafeError).isRetryable, false);
        return true;
      },
      JSON.stringify(records)
    );
  }
  assert.deepEqual(destinations(socks.records), []);
  assert.equal(origin.requests.length, 0);
});

// ── Rebinding, redirects, retries ──────────────────────────────────────────────────────────

test("cross-attempt rebinding on a pinned proxy route is refused before the second connect", async () => {
  origin.routes.set("/flaky", (_req, res) => {
    res.writeHead(503).end("busy");
  });
  const answers = [[{ address: PUBLIC_V4, family: 4 }], [{ address: "127.0.0.1", family: 4 }]];
  let lookups = 0;
  await assert.rejects(
    safeOutboundFetch(originUrl(origin, "/flaky"), {
      guard: "public-only",
      proxyConfig: socks.url,
      remoteDnsLookup: async () => answers[Math.min(lookups++, 1)],
      timeoutMs: 5000,
      retry: { attempts: 3, backoffMs: [0], methods: ["GET"], statusCodes: [503] },
    }),
    (error) => isSafeError(error, "URL_GUARD_BLOCKED")
  );
  assert.equal(lookups, 2);
  assert.deepEqual(
    destinations(socks.records).map((r) => r.host),
    [PUBLIC_V4]
  );
  assert.equal(origin.requests.length, 1);
});

test("allowRedirect re-validates every hop on a pinned proxy route", async () => {
  const remoteDnsLookup = async (): Promise<Answer[]> => [{ address: PUBLIC_V4, family: 4 }];
  origin.routes.set("/start", (_req, res) => {
    res.writeHead(302, { location: "/final" }).end();
  });
  origin.routes.set("/to-private", (_req, res) => {
    res.writeHead(302, { location: "https://127.0.0.1/admin" }).end();
  });

  const followed = await safeOutboundFetch(originUrl(origin, "/start"), {
    guard: "public-only",
    proxyConfig: connect.url,
    remoteDnsLookup,
    allowRedirect: true,
    timeoutMs: 5000,
    retry: false,
  });
  assert.equal(followed.status, 200);
  assert.deepEqual(await followed.json(), { ok: true, path: "/final" });
  assert.deepEqual(
    origin.requests.map((r) => r.path),
    ["/start", "/final"]
  );
  // Each hop got its own pinned CONNECT to the validated IP.
  assert.deepEqual(
    connect.records.map((r) => r.authority),
    [`${PUBLIC_V4}:${origin.port}`, `${PUBLIC_V4}:${origin.port}`]
  );

  await assert.rejects(
    safeOutboundFetch(originUrl(origin, "/to-private"), {
      guard: "public-only",
      proxyConfig: connect.url,
      remoteDnsLookup,
      allowRedirect: true,
      timeoutMs: 5000,
      retry: false,
    }),
    (error) => isSafeError(error, "URL_GUARD_BLOCKED")
  );
  assert.equal(connect.records.length, 3);
});

// ── Cancellation and the shared deadline ───────────────────────────────────────────────────

test("an abort mid-DoH stops the request with no destination connect", async () => {
  process.env.OMNIROUTE_PUBLIC_ONLY_REMOTE_DNS_URL = dohUrl();
  origin.dohMode = "stall";
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 100);
  const startedAt = Date.now();
  await assert.rejects(
    safeOutboundFetch(originUrl(origin), {
      guard: "public-only",
      proxyConfig: socks.url,
      signal: controller.signal,
      timeoutMs: 5000,
      retry: { attempts: 3, backoffMs: [0], methods: ["GET"] },
    }),
    (error) => {
      isSafeError(error, "TIMEOUT");
      assert.equal((error as SafeError).isRetryable, false);
      return true;
    }
  );
  assert.ok(Date.now() - startedAt < 2000);
  assert.deepEqual(destinations(socks.records), []);
});

test("a stalled DoH resolver is bounded by the request timeout, not the lookup cap", async () => {
  process.env.OMNIROUTE_PUBLIC_ONLY_REMOTE_DNS_URL = dohUrl();
  origin.dohMode = "stall";
  const startedAt = Date.now();
  await assert.rejects(
    safeOutboundFetch(originUrl(origin), {
      guard: "public-only",
      proxyConfig: connect.url,
      timeoutMs: 300,
      retry: { attempts: 3, backoffMs: [0], methods: ["GET"] },
    }),
    (error) => {
      isSafeError(error, "TIMEOUT");
      assert.equal((error as SafeError).timeoutMs, 300);
      assert.equal((error as SafeError).attempts, 1);
      return true;
    }
  );
  assert.ok(Date.now() - startedAt < 2000);
  assert.deepEqual(connectDestinations(connect), []);
});

test("an abort or the deadline mid-SOCKS5 handshake ends the pinned connect promptly", async () => {
  const remoteDnsLookup = async (): Promise<Answer[]> => [{ address: PUBLIC_V4, family: 4 }];
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 100);
  let startedAt = Date.now();
  await assert.rejects(
    safeOutboundFetch(originUrl(origin), {
      guard: "public-only",
      proxyConfig: stalledSocks.url,
      remoteDnsLookup,
      signal: controller.signal,
      timeoutMs: 10000,
      retry: false,
    }),
    (error) => {
      isSafeError(error, "TIMEOUT");
      assert.equal((error as SafeError).isRetryable, false);
      return true;
    }
  );
  assert.ok(Date.now() - startedAt < 2000);

  startedAt = Date.now();
  await assert.rejects(
    safeOutboundFetch(originUrl(origin), {
      guard: "public-only",
      proxyConfig: stalledSocks.url,
      remoteDnsLookup,
      timeoutMs: 300,
      retry: { attempts: 3, backoffMs: [0], methods: ["GET"] },
    }),
    (error) => isSafeError(error, "TIMEOUT")
  );
  assert.ok(Date.now() - startedAt < 2000);
  // The stalled proxy was asked for the pinned IP both times, never the hostname.
  assert.ok(stalledSocks.records.length >= 2);
  assert.ok(stalledSocks.records.every((r) => r.atyp === 1 && r.host === PUBLIC_V4));
  assert.equal(origin.requests.length, 0);
});

// ── Direct pinned dispatcher against the real local HTTPS origin ───────────────────────────

test("createPinnedDirectDispatcher connects only to the pinned IP with SNI + cert verification", async () => {
  // origin.fixture.test has no real DNS record: success proves the pinned lookup was used.
  const pinned = createPinnedDirectDispatcher("origin.fixture.test", [
    { address: "127.0.0.1", family: 4 },
  ]);
  const response = await undiciFetch(originUrl(origin, "/direct-pinned"), {
    dispatcher: pinned.dispatcher,
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, path: "/direct-pinned" });
  assert.equal(origin.requests[0].host, `origin.fixture.test:${origin.port}`);
  assert.equal(origin.requests[0].servername, "origin.fixture.test");
  await pinned.close();

  const wrongCert = createPinnedDirectDispatcher("origin.fixture.test", [
    { address: "127.0.0.1", family: 4 },
  ]);
  await assert.rejects(
    undiciFetch(originUrl(wrongOrigin), { dispatcher: wrongCert.dispatcher }),
    (error: Error & { cause?: { code?: string } }) => {
      assert.equal(error.cause?.code, "ERR_TLS_CERT_ALTNAME_INVALID");
      return true;
    }
  );
  await wrongCert.destroy();
  assert.equal(wrongOrigin.requests.length, 0);

  // Any other name is refused by the pinned lookup instead of being resolved.
  const otherName = createPinnedDirectDispatcher("origin.fixture.test", [
    { address: "127.0.0.1", family: 4 },
  ]);
  await assert.rejects(
    undiciFetch(`https://doh.fixture.test:${origin.port}/x`, { dispatcher: otherName.dispatcher }),
    (error: Error & { cause?: { code?: string } }) => {
      assert.equal(error.cause?.code, "ENOTFOUND");
      return true;
    }
  );
  await otherName.destroy();
  assert.equal(origin.requests.length, 1);
});
