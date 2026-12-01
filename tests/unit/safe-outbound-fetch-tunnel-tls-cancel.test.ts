/**
 * Codex round 12 [P2-1]: a pinned SOCKS5 / HTTP CONNECT tunnel stays bounded by the request
 * deadline and the caller's signal through the destination TLS handshake. A destination that
 * accepts the tunnelled TCP stream and never answers the ClientHello must not keep the tunnel
 * open until undici's own ~10s connect timeout once the request has timed out or been aborted.
 *
 * Local fixtures only: an ephemeral OpenSSL CA installed with `tls.setDefaultCACertificates`
 * (verification is never disabled), a CONNECT and a SOCKS5 proxy that tunnel every destination
 * to 127.0.0.1, a raw TCP "TLS stall" server, and a `remoteDnsLookup` stub returning a public IP.
 */
import test, { after, afterEach, before } from "node:test";
import assert from "node:assert/strict";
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
  startSocks5Proxy,
  type ConnectFixture,
  type HttpsFixture,
  type SocksFixture,
} from "./_helpers/proxyDnsFixtures.ts";

const { SafeOutboundFetchError, safeOutboundFetch } =
  await import("../../src/shared/network/safeOutboundFetch.ts");
const { clearDispatcherCache } = await import("../../open-sse/utils/proxyDispatcher.ts");
const {
  createPinnedProxyDispatcher,
  isSocksProxyEstablishmentError,
  parseActiveProxyUrl,
  selectPinnedAddress,
  tagProxyUnreachable,
} = await import("../../src/shared/network/safeOutboundProxyPolicy.ts");

type SafeError = InstanceType<typeof SafeOutboundFetchError>;

const PUBLIC_V4 = "93.184.216.34";
const ORIGINAL_DEFAULT_CAS = tls.getCACertificates("default");
const restoreEnv = snapshotEnv(PROXY_ENV_NAMES);

const pki = createLeafSet({ origin: ["origin.fixture.test"], wrong: ["other.fixture.test"] });
// Valid name, but issued by a CA that is never installed.
const untrusted = createLeafSet({ origin: ["origin.fixture.test"] });

/**
 * Accepts TCP, reads the ClientHello and never answers: a TLS handshake that stalls. With
 * `reads: false` it never reads at all, so only a TCP reset (not a FIN) can reach it.
 */
async function startTlsStallServer(options: { reads?: boolean } = {}) {
  const state = { connections: 0, helloBytes: 0, open: new Set<net.Socket>() };
  const server = net.createServer((socket) => {
    state.connections += 1;
    state.open.add(socket);
    if (options.reads !== false) {
      socket.on("data", (chunk: Buffer) => {
        state.helloBytes += chunk.length;
      });
    }
    socket.on("error", () => {});
    socket.on("close", () => state.open.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as net.AddressInfo).port;
  const close = () => {
    for (const socket of state.open) socket.destroy();
    return new Promise<void>((resolve) => server.close(() => resolve()));
  };
  const reset = () => {
    state.connections = 0;
    state.helloBytes = 0;
  };
  return { state, port, close, reset };
}

let origin: HttpsFixture;
let wrongOrigin: HttpsFixture;
let untrustedOrigin: HttpsFixture;
let connect: ConnectFixture;
let socks: SocksFixture;
let stall: Awaited<ReturnType<typeof startTlsStallServer>>;
const unhandled: unknown[] = [];
const onUnhandled = (reason: unknown) => unhandled.push(reason);

const remoteDnsLookup = async () => [{ address: PUBLIC_V4, family: 4 }];
const proxies = () => [
  { name: "CONNECT", url: connect.url },
  { name: "SOCKS5", url: socks.url },
];

function viaProxy(
  proxyUrl: string,
  url: string,
  extra: { timeoutMs: number; signal?: AbortSignal }
) {
  return safeOutboundFetch(url, {
    guard: "public-only",
    proxyConfig: proxyUrl,
    remoteDnsLookup,
    retry: false,
    ...extra,
  });
}

before(async () => {
  tls.setDefaultCACertificates([pki.caPem]);
  clearProxyEnv();
  process.on("unhandledRejection", onUnhandled);
  origin = await startHttpsFixture(pki.leaves.origin);
  wrongOrigin = await startHttpsFixture(pki.leaves.wrong);
  untrustedOrigin = await startHttpsFixture(untrusted.leaves.origin);
  connect = await startConnectProxy();
  socks = await startSocks5Proxy();
  stall = await startTlsStallServer();
  // Warm the pinned proxy path so the short budgets below measure the handshake, not imports.
  for (const proxy of proxies()) {
    const warm = await viaProxy(proxy.url, originUrl(origin, "/warm"), { timeoutMs: 5000 });
    await warm.text();
  }
});

afterEach(() => {
  clearDispatcherCache();
  clearProxyEnv();
  // Each case asserts its own tunnel closed; a leftover must not leak into the next case.
  for (const socket of stall.state.open) socket.destroy();
  stall.reset();
  origin.requests.length = 0;
  connect.records.length = 0;
  socks.records.length = 0;
});

after(async () => {
  clearDispatcherCache();
  await Promise.all(
    [origin, wrongOrigin, untrustedOrigin, connect, socks, stall].map((f) => f.close())
  );
  process.off("unhandledRejection", onUnhandled);
  tls.setDefaultCACertificates(ORIGINAL_DEFAULT_CAS);
  restoreEnv();
});

function originUrl(fixture: { port: number }, path: string) {
  return `https://origin.fixture.test:${fixture.port}${path}`;
}

async function waitFor(check: () => boolean, limitMs = 1000): Promise<boolean> {
  const until = Date.now() + limitMs;
  while (!check() && Date.now() < until) await new Promise((r) => setTimeout(r, 5));
  return check();
}

function assertSafeError(error: unknown, code: string): asserts error is SafeError {
  assert.ok(error instanceof SafeOutboundFetchError, `expected SafeOutboundFetchError: ${error}`);
  assert.equal((error as SafeError).code, code, (error as Error).message);
}

/** The stalled handshake really started: the tunnel reached the stall server with a ClientHello. */
function assertHandshakeStalled() {
  assert.equal(stall.state.connections, 1, "one tunnelled connection to the stall server");
  assert.ok(stall.state.helloBytes > 0, "the ClientHello went through the tunnel");
}

/** The tunnel is torn down promptly — not at undici's ~10s connect timeout. */
async function assertTunnelClosedPromptly() {
  const closed = await waitFor(() => stall.state.open.size === 0, 1000);
  assert.ok(closed, `tunnel still open: ${stall.state.open.size} socket(s)`);
}

for (const proxyName of ["CONNECT", "SOCKS5"] as const) {
  const proxyUrl = () => (proxyName === "CONNECT" ? connect.url : socks.url);

  test(`R12 P2-1: ${proxyName} + TLS-stalling destination + short timeoutMs closes the tunnel`, async () => {
    const startedAt = Date.now();
    await assert.rejects(
      viaProxy(proxyUrl(), originUrl(stall, "/stall"), { timeoutMs: 300 }),
      (error) => {
        assertSafeError(error, "TIMEOUT");
        assert.equal(error.timeoutMs, 300);
        return true;
      }
    );
    const elapsed = Date.now() - startedAt;
    assert.ok(elapsed >= 250 && elapsed < 1000, `took ${elapsed}ms`);
    assertHandshakeStalled();
    await assertTunnelClosedPromptly();
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(unhandled, []);
  });

  test(`R12 P2-1: ${proxyName} + TLS-stalling destination + caller abort closes the tunnel`, async () => {
    const controller = new AbortController();
    void waitFor(() => stall.state.helloBytes > 0, 3000).then(() =>
      controller.abort(new Error("caller-abort-during-tls"))
    );
    const startedAt = Date.now();
    await assert.rejects(
      viaProxy(proxyUrl(), originUrl(stall, "/stall"), {
        timeoutMs: 5000,
        signal: controller.signal,
      }),
      (error) => {
        assertSafeError(error, "TIMEOUT");
        assert.equal(error.isRetryable, false);
        return true;
      }
    );
    assert.ok(Date.now() - startedAt < 1500, `took ${Date.now() - startedAt}ms`);
    assertHandshakeStalled();
    await assertTunnelClosedPromptly();
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(unhandled, []);
  });
}

test("R12 P2-1 control: valid TLS over pinned CONNECT and SOCKS5 still succeeds", async () => {
  for (const proxy of proxies()) {
    const response = await viaProxy(proxy.url, originUrl(origin, `/ok-${proxy.name}`), {
      timeoutMs: 5000,
    });
    assert.equal(response.status, 200, proxy.name);
    assert.deepEqual(await response.json(), { ok: true, path: `/ok-${proxy.name}` });
  }
  assert.deepEqual(
    origin.requests.map((request) => request.servername),
    ["origin.fixture.test", "origin.fixture.test"]
  );
  assert.deepEqual(
    connect.records.map((record) => record.authority),
    [`${PUBLIC_V4}:${origin.port}`]
  );
  assert.deepEqual(
    socks.records.map((record) => [record.atyp, record.host, record.port]),
    [[1, PUBLIC_V4, origin.port]]
  );
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(unhandled, []);
});

test("R12 P2-1 control: destination TLS errors stay NETWORK_ERROR, not PROXY_UNREACHABLE", async () => {
  const cases = [
    { fixture: () => wrongOrigin, reason: /altnames/ },
    { fixture: () => untrustedOrigin, reason: /certificate|verify/i },
  ];
  for (const proxy of proxies()) {
    for (const { fixture, reason } of cases) {
      await assert.rejects(
        viaProxy(proxy.url, originUrl(fixture(), "/tls-error"), { timeoutMs: 5000 }),
        (error) => {
          assertSafeError(error, "NETWORK_ERROR");
          const cause = error.cause as (Error & { code?: string }) | undefined;
          assert.match(`${error.message} ${String(cause)}`, reason, proxy.name);
          assert.notEqual(cause?.code, "PROXY_UNREACHABLE", proxy.name);
          assert.equal(error.isRetryable, true, proxy.name);
          return true;
        }
      );
    }
  }
  assert.equal(wrongOrigin.requests.length + untrustedOrigin.requests.length, 0);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(unhandled, []);
});

// ── Codex R13 [P2-3]: one cancellation gate at every tunnel entry and socket handoff ─────────

/** Plain-HTTP origin that also tracks its open sockets (the far end of a tunnel). */
async function startTrackedHttpOrigin() {
  const requests: string[] = [];
  const open = new Set<net.Socket>();
  const server = http.createServer((req, res) => {
    requests.push(req.url ?? "/");
    res.writeHead(200, { "content-type": "application/json" }).end('{"ok":true}');
  });
  server.on("connection", (socket: net.Socket) => {
    open.add(socket);
    socket.on("close", () => open.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as net.AddressInfo).port;
  const close = () => {
    for (const socket of open) socket.destroy();
    return new Promise<void>((resolve) => server.close(() => resolve()));
  };
  return { port, requests, open, close };
}

type ConnectFn = (...args: unknown[]) => net.Socket;

/**
 * Hook the next client socket created through `mod.connect` (`node:net` / `node:tls`). When
 * `stall` is given, the first `event` it accepts blocks the event loop until `stall.until`
 * before any other listener runs: the I/O that completes the step then lands after the deadline
 * but BEFORE the overdue timer callback, like a GC pause or a CPU-bound turn would.
 */
function hookNextConnect(
  mod: object,
  stall?: { event: string; until: number; when?: (arg: unknown) => boolean }
) {
  const target = mod as { connect: ConnectFn };
  const original = target.connect;
  const hooked: { socket: net.Socket | null; stalled: boolean } = { socket: null, stalled: false };
  target.connect = function (this: unknown, ...args: unknown[]) {
    const socket = Reflect.apply(original, this, args) as net.Socket;
    if (hooked.socket) return socket;
    hooked.socket = socket;
    if (stall) {
      const onEvent = (arg: unknown) => {
        if (stall.when && !stall.when(arg)) return;
        socket.removeListener(stall.event, onEvent);
        while (Date.now() < stall.until);
        hooked.stalled = true;
      };
      socket.prependListener(stall.event, onEvent);
    }
    return socket;
  };
  return { hooked, restore: () => void (target.connect = original) };
}

function pinnedFor(proxyUrl: string, extra: { deadline?: number; signal?: AbortSignal }) {
  return createPinnedProxyDispatcher({
    proxy: parseActiveProxyUrl(proxyUrl),
    proxyUrl,
    originalHostname: "origin.fixture.test",
    addresses: [{ address: PUBLIC_V4, family: 4 }],
    attempt: 1,
    ...extra,
  });
}

async function assertSocketClosed(socket: net.Socket | null, label: string) {
  assert.ok(socket, `${label} socket was created`);
  assert.ok(await waitFor(() => socket.destroyed, 1000), `${label} socket still open`);
}

const DEADLINE_MS = 150;

for (const proxyName of ["CONNECT", "SOCKS5"] as const) {
  const proxyUrl = () => (proxyName === "CONNECT" ? connect.url : socks.url);

  test(`R13 P2-3: ${proxyName} TLS completing past the deadline before the timer fires is refused`, async () => {
    const deadline = Date.now() + DEADLINE_MS;
    const tunnelHook = hookNextConnect(net);
    const tlsHook = hookNextConnect(tls, { event: "secureConnect", until: deadline + 20 });
    const pinned = pinnedFor(proxyUrl(), { deadline });
    try {
      await assert.rejects(
        pinned.dispatcher.request({
          origin: originUrl(origin, ""),
          path: "/overdue-tls",
          method: "GET",
        }),
        (error: Error & { code?: string }) => {
          assert.equal(error.code, "ETIMEDOUT", error.message);
          return true;
        }
      );
      assert.ok(tlsHook.hooked.stalled, "the destination TLS handshake completed under the stall");
      assert.equal(origin.requests.length, 0, "no request was sent past the deadline");
      await assertSocketClosed(tlsHook.hooked.socket, "TLS");
      await assertSocketClosed(tunnelHook.hooked.socket, "tunnel");
    } finally {
      tunnelHook.restore();
      tlsHook.restore();
      await pinned.destroy();
    }
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(unhandled, []);
  });

  test(`R13 P2-3: ${proxyName} plain-HTTP tunnel handoff past the deadline before the timer fires is refused`, async () => {
    const httpOrigin = await startTrackedHttpOrigin();
    const deadline = Date.now() + DEADLINE_MS;
    // CONNECT: undici reads the `200` on 'readable'. SOCKS5: the 10-byte connect reply on 'data'.
    const tunnelHook = hookNextConnect(net, {
      event: proxyName === "CONNECT" ? "readable" : "data",
      until: deadline + 20,
      when: (chunk) => proxyName === "CONNECT" || (Buffer.isBuffer(chunk) && chunk.length >= 10),
    });
    const pinned = pinnedFor(proxyUrl(), { deadline });
    try {
      await assert.rejects(
        pinned.dispatcher.request({
          origin: `http://origin.fixture.test:${httpOrigin.port}`,
          path: "/overdue-plain",
          method: "GET",
        }),
        (error: Error & { code?: string }) => {
          assert.equal(error.code, "ETIMEDOUT", error.message);
          return true;
        }
      );
      assert.ok(tunnelHook.hooked.stalled, "the proxy reply arrived under the stall");
      assert.equal(httpOrigin.requests.length, 0, "no request was sent past the deadline");
      await assertSocketClosed(tunnelHook.hooked.socket, "tunnel");
      assert.ok(await waitFor(() => httpOrigin.open.size === 0), "tunnelled origin socket open");
    } finally {
      tunnelHook.restore();
      await pinned.destroy();
      await httpOrigin.close();
    }
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(unhandled, []);
  });

  test(`R13 P2-3: ${proxyName} entry with an aborted signal AND an elapsed deadline fails fast as AbortError`, async () => {
    const proxyConnections = () => (proxyName === "CONNECT" ? connect : socks).connections;
    const connectionsBefore = proxyConnections();
    const controller = new AbortController();
    controller.abort();
    const pinned = pinnedFor(proxyUrl(), { deadline: Date.now() - 1, signal: controller.signal });
    const startedAt = Date.now();
    try {
      await assert.rejects(
        pinned.dispatcher.request({
          origin: originUrl(origin, ""),
          path: "/aborted-and-expired",
          method: "GET",
        }),
        (error: Error) => {
          assert.equal(error.name, "AbortError", error.message);
          return true;
        }
      );
    } finally {
      await pinned.destroy();
    }
    assert.ok(Date.now() - startedAt < 500, `took ${Date.now() - startedAt}ms`);
    assert.equal(connect.records.length + socks.records.length, 0, "no proxy request");
    assert.equal(proxyConnections(), connectionsBefore, "no proxy connection");
    assert.equal(origin.requests.length, 0);
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(unhandled, []);
  });
}

test("R13 P2-3 control: plain-HTTP over pinned CONNECT and SOCKS5 still succeeds", async () => {
  const httpOrigin = await startTrackedHttpOrigin();
  try {
    for (const proxy of proxies()) {
      const pinned = pinnedFor(proxy.url, { deadline: Date.now() + 5000 });
      try {
        const res = await pinned.dispatcher.request({
          origin: `http://origin.fixture.test:${httpOrigin.port}`,
          path: `/plain-${proxy.name}`,
          method: "GET",
        });
        assert.equal(res.statusCode, 200, proxy.name);
        assert.deepEqual(await res.body.json(), { ok: true });
      } finally {
        await pinned.destroy();
      }
    }
    assert.deepEqual(httpOrigin.requests, ["/plain-CONNECT", "/plain-SOCKS5"]);
  } finally {
    await httpOrigin.close();
  }
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(unhandled, []);
});

// ── Codex R14 [P2-1]: `?family=` pins the proxy hop only; every destination family stays ──

const V4_1 = "93.184.216.34";
const V4_2 = "93.184.216.35";
const V6_1 = "2606:2800:220:1:248:1893:25c8:1946";
const V6_2 = "2606:2800:220:1:248:1893:25c8:1947";
const v4 = (address: string) => ({ address, family: 4 });
const v6 = (address: string) => ({ address, family: 6 });

function pinnedSequence(
  addresses: Array<{ address: string; family: number }>,
  family: 4 | 6 | null
) {
  return [1, 2, 3, 4].map((attempt) => selectPinnedAddress(addresses, family, attempt));
}

test("R14 P2-1: selectPinnedAddress interleaves families starting with the directive", () => {
  assert.deepEqual(pinnedSequence([v4(V4_1), v6(V6_1)], 6), [V6_1, V4_1, V6_1, V4_1]);
  assert.deepEqual(pinnedSequence([v4(V4_1), v6(V6_1)], 4), [V4_1, V6_1, V4_1, V6_1]);
  const multi = [v4(V4_1), v4(V4_2), v6(V6_1), v6(V6_2)];
  // Attempt 2 reaches the other family even with several AAAA records (`attempts: 2`).
  assert.deepEqual(pinnedSequence(multi, 6), [V6_1, V4_1, V6_2, V4_2]);
  assert.deepEqual(pinnedSequence(multi, null), [V4_1, V6_1, V4_2, V6_2]);
  // A single-family answer is used as is, whatever family the proxy hop is pinned to.
  assert.deepEqual(pinnedSequence([v4(V4_1), v4(V4_2)], 6), [V4_1, V4_2, V4_1, V4_2]);
});

/** CONNECT proxy on [::1] whose own egress is IPv4-only: IPv6 destinations get HTTP 502. */
async function startIpv6ProxyWithIpv4Egress() {
  const seenAuthorities: string[] = [];
  const sockets = new Set<net.Socket>();
  const server = http.createServer((_req, res) => res.writeHead(405).end());
  server.on("connection", (socket: net.Socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  server.on("connect", (req, clientSocket: net.Socket, head: Buffer) => {
    const authority = req.url ?? "";
    seenAuthorities.push(authority);
    if (authority.startsWith("[")) {
      clientSocket.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
      return;
    }
    const port = Number(authority.slice(authority.lastIndexOf(":") + 1));
    const upstream = net.connect({ host: "127.0.0.1", port }, () => {
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    upstream.on("error", () => clientSocket.destroy());
    clientSocket.on("error", () => upstream.destroy());
  });
  await new Promise<void>((resolve) => server.listen(0, "::1", resolve));
  const port = (server.address() as net.AddressInfo).port;
  const close = () => {
    for (const socket of sockets) socket.destroy();
    return new Promise<void>((resolve) => server.close(() => resolve()));
  };
  return { url: `http://[::1]:${port}?family=ipv6`, seenAuthorities, close };
}

test("R14 P2-1: IPv6-reached proxy with IPv4-only egress falls back to the A record on attempt 2", async () => {
  const proxy = await startIpv6ProxyWithIpv4Egress();
  try {
    const response = await safeOutboundFetch(originUrl(origin, "/dual-stack"), {
      guard: "public-only",
      proxyConfig: proxy.url,
      remoteDnsLookup: async () => [v6(V6_1), v6(V6_2), v4(V4_1)],
      timeoutMs: 5000,
      retry: { attempts: 2, backoffMs: [10], methods: ["GET"] },
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true, path: "/dual-stack" });
    assert.deepEqual(proxy.seenAuthorities, [`[${V6_1}]:${origin.port}`, `${V4_1}:${origin.port}`]);
    assert.equal(origin.requests.length, 1);
  } finally {
    await proxy.close();
  }
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(unhandled, []);
});

// ── Codex R14 [P2-4]: undici's proxy connect timeout is a non-retryable PROXY_UNREACHABLE ──

test("R14 P2-4: tagProxyUnreachable reads the own and the cause code, never ETIMEDOUT", () => {
  const tagged = (error: object) => (tagProxyUnreachable(error) as { code?: string }).code;
  assert.equal(tagged({ code: "UND_ERR_CONNECT_TIMEOUT" }), "PROXY_UNREACHABLE");
  assert.equal(tagged({ cause: { code: "UND_ERR_CONNECT_TIMEOUT" } }), "PROXY_UNREACHABLE");
  assert.equal(tagged({ code: "ECONNREFUSED" }), "PROXY_UNREACHABLE");
  assert.equal(tagged({ code: "ETIMEDOUT" }), "ETIMEDOUT");
  assert.equal(tagged({ cause: { code: "ETIMEDOUT" } }), undefined);
  assert.equal(tagged({ code: "ERR_TLS_CERT_ALTNAME_INVALID" }), "ERR_TLS_CERT_ALTNAME_INVALID");
});

test("R14 P2-4: an HTTPS proxy that never answers the ClientHello fails once as PROXY_UNREACHABLE", async () => {
  const proxyStall = await startTlsStallServer();
  let dnsCalls = 0;
  try {
    await assert.rejects(
      safeOutboundFetch("https://origin.fixture.test/v1/models", {
        guard: "public-only",
        proxyConfig: `https://127.0.0.1:${proxyStall.port}`,
        remoteDnsLookup: async () => {
          dnsCalls += 1;
          return [v4(PUBLIC_V4)];
        },
        timeoutMs: 25_000,
        retry: { attempts: 2, backoffMs: [10], methods: ["GET"] },
      }),
      (error) => {
        assertSafeError(error, "NETWORK_ERROR");
        assert.equal(error.isRetryable, false);
        assert.equal((error.cause as { code?: string } | undefined)?.code, "PROXY_UNREACHABLE");
        assert.equal(error.attempts, 1);
        return true;
      }
    );
    assert.equal(dnsCalls, 1);
    assert.equal(proxyStall.state.connections, 1, "the proxy hop was attempted once");
  } finally {
    await proxyStall.close();
  }
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(unhandled, []);
});

// ── Codex R15 [P2-1]/[P2-4]: proxy-hop failures undici would re-dial, and the SOCKS5 cap ──────

type FetchOptions = NonNullable<Parameters<typeof safeOutboundFetch>[1]>;

const RETRY_POLICIES: Array<[string, FetchOptions["retry"]]> = [
  ["retry: false", false],
  ["retry: { attempts: 2 }", { attempts: 2, backoffMs: [10], methods: ["GET"] }],
];

/** Fetch through `proxyConfig` once, counting remote DNS lookups; returns the rejection. */
async function failingFetch(
  url: string,
  proxyConfig: string,
  extra: Pick<FetchOptions, "timeoutMs" | "retry">
) {
  const dns = { calls: 0 };
  const startedAt = Date.now();
  const error = await safeOutboundFetch(url, {
    guard: "public-only",
    proxyConfig,
    remoteDnsLookup: async () => {
      dns.calls += 1;
      return [v4(PUBLIC_V4)];
    },
    ...extra,
  }).then(
    () => assert.fail("expected the proxied fetch to fail"),
    (rejection: unknown) => rejection
  );
  assert.ok(error instanceof SafeOutboundFetchError, `expected SafeOutboundFetchError: ${error}`);
  return { error: error as SafeError, dnsCalls: dns.calls, elapsed: Date.now() - startedAt };
}

/** One attempt, non-retryable, `cause.code: PROXY_UNREACHABLE`. */
function assertProxyUnreachableOnce(error: SafeError, label: string) {
  assert.equal(error.code, "NETWORK_ERROR", `${label}: ${error.message}`);
  assert.equal(error.isRetryable, false, label);
  assert.equal(error.attempts, 1, label);
  assert.equal((error.cause as { code?: string } | undefined)?.code, "PROXY_UNREACHABLE", label);
}

test("R15 P2-1: tagProxyUnreachable re-codes UND_ERR_SOCKET / UND_ERR_INFO, never ETIMEDOUT", () => {
  const tagged = (error: object) => (tagProxyUnreachable(error) as { code?: string }).code;
  for (const code of ["UND_ERR_SOCKET", "UND_ERR_INFO", "UND_ERR_HEADERS_TIMEOUT"]) {
    assert.equal(tagged({ code }), "PROXY_UNREACHABLE", code);
    assert.equal(tagged({ cause: { code } }), "PROXY_UNREACHABLE", `cause ${code}`);
  }
  assert.equal(tagged({ code: "ETIMEDOUT" }), "ETIMEDOUT");
  assert.equal(tagged({ code: "ERR_TLS_CERT_ALTNAME_INVALID" }), "ERR_TLS_CERT_ALTNAME_INVALID");
});

for (const [retryLabel, retry] of RETRY_POLICIES) {
  test(`R15 P2-1: a CONNECT proxy that closes before answering fails once (${retryLabel})`, async () => {
    const accepts = { count: 0 };
    const sockets = new Set<net.Socket>();
    const finProxy = net.createServer((socket) => {
      accepts.count += 1;
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
      socket.on("error", () => {});
      socket.once("data", () => socket.end());
    });
    await new Promise<void>((resolve) => finProxy.listen(0, "127.0.0.1", resolve));
    const port = (finProxy.address() as net.AddressInfo).port;
    try {
      const { error, dnsCalls, elapsed } = await failingFetch(
        "https://origin.fixture.test/v1/models",
        `http://127.0.0.1:${port}`,
        { timeoutMs: 5000, retry }
      );
      assertProxyUnreachableOnce(error, retryLabel);
      assert.ok(elapsed < 1000, `took ${elapsed}ms`);
      assert.equal(dnsCalls, 1);
      assert.equal(accepts.count, 1, "no undici reconnect storm against the proxy");
    } finally {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => finProxy.close(() => resolve()));
    }
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(unhandled, []);
  });

  test(`R15 P2-1: an HTTPS proxy whose cert misses its name fails once (${retryLabel})`, async () => {
    const wrongProxy = await startConnectProxy({ tls: pki.leaves.wrong });
    try {
      for (const destination of ["https", "http"]) {
        const before = wrongProxy.connections;
        const { error, dnsCalls } = await failingFetch(
          `${destination}://origin.fixture.test:${origin.port}/proxy-san`,
          wrongProxy.url,
          { timeoutMs: 5000, retry }
        );
        assertProxyUnreachableOnce(error, `${retryLabel} ${destination}`);
        assert.equal(dnsCalls, 1, destination);
        assert.equal(wrongProxy.connections - before, 1, `${destination}: one proxy connection`);
      }
      assert.equal(wrongProxy.records.length, 0, "no CONNECT went over the untrusted proxy hop");
      assert.equal(origin.requests.length, 0);
    } finally {
      await wrongProxy.close();
    }
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(unhandled, []);
  });
}

/** Run `fn` with SOCKS_HANDSHAKE_TIMEOUT_MS set, restoring the previous value afterwards. */
async function withSocksHandshakeTimeout<T>(value: string, fn: () => Promise<T>): Promise<T> {
  const previous = process.env.SOCKS_HANDSHAKE_TIMEOUT_MS;
  process.env.SOCKS_HANDSHAKE_TIMEOUT_MS = value;
  try {
    return await fn();
  } finally {
    if (previous === undefined) delete process.env.SOCKS_HANDSHAKE_TIMEOUT_MS;
    else process.env.SOCKS_HANDSHAKE_TIMEOUT_MS = previous;
  }
}

test("R15 P2-4: SOCKS_HANDSHAKE_TIMEOUT_MS expiring inside the request budget fails once as PROXY_UNREACHABLE", async () => {
  const socksStall = await startTlsStallServer();
  try {
    const { error, dnsCalls } = await withSocksHandshakeTimeout("50", () =>
      failingFetch(
        "https://origin.fixture.test/v1/models",
        `socks5://127.0.0.1:${socksStall.port}`,
        {
          timeoutMs: 1500,
          retry: { attempts: 3, backoffMs: [10, 10], methods: ["GET"] },
        }
      )
    );
    assertProxyUnreachableOnce(error, "SOCKS5 cap");
    assert.equal(dnsCalls, 1);
    assert.equal(socksStall.state.connections, 1, "the SOCKS5 proxy was dialled once");
  } finally {
    await socksStall.close();
  }
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(unhandled, []);
});

test("R15 P2-4 control: a request deadline shorter than the SOCKS5 cap stays a TIMEOUT", async () => {
  const socksStall = await startTlsStallServer();
  try {
    const { error } = await withSocksHandshakeTimeout("5000", () =>
      failingFetch(
        "https://origin.fixture.test/v1/models",
        `socks5://127.0.0.1:${socksStall.port}`,
        {
          timeoutMs: 80,
          retry: { attempts: 2, backoffMs: [10], methods: ["GET"] },
        }
      )
    );
    assert.equal(error.code, "TIMEOUT", error.message);
    assert.equal(error.attempts, 1);
    assert.notEqual((error.cause as { code?: string } | undefined)?.code, "PROXY_UNREACHABLE");
  } finally {
    await socksStall.close();
  }
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(unhandled, []);
});

// ── Codex R16 [P2-1]: a cancelled HTTPS proxy TLS handshake closes the proxy socket at once ──

/** The proxy-side socket is closed promptly — not at undici's ~10s connect timeout. */
async function assertProxyClosedPromptly(state: { open: Set<net.Socket> }, label: string) {
  const closed = await waitFor(() => state.open.size === 0, 500);
  assert.ok(closed, `${label}: ${state.open.size} proxy socket(s) still open`);
}

for (const reads of [true, false]) {
  for (const trigger of ["request deadline", "caller abort"] as const) {
    const label = `${trigger}, ${reads ? "reading" : "never-reading"} proxy`;

    test(`R16 P2-1: ${label} during a stalled HTTPS proxy TLS handshake`, async () => {
      const proxyStall = await startTlsStallServer({ reads });
      const controller = new AbortController();
      const abortTimer =
        trigger === "caller abort"
          ? setTimeout(() => controller.abort(new Error("caller-abort")), 50)
          : undefined;
      try {
        const startedAt = Date.now();
        await assert.rejects(
          viaProxy(`https://127.0.0.1:${proxyStall.port}`, originUrl(origin, "/p"), {
            timeoutMs: trigger === "caller abort" ? 5000 : 80,
            signal: controller.signal,
          }),
          (error) => {
            assertSafeError(error, "TIMEOUT");
            if (trigger === "caller abort") assert.equal(error.isRetryable, false);
            return true;
          }
        );
        assert.ok(Date.now() - startedAt < 1000, `took ${Date.now() - startedAt}ms`);
        assert.equal(proxyStall.state.connections, 1);
        await assertProxyClosedPromptly(proxyStall.state, label);
      } finally {
        clearTimeout(abortTimer);
        await proxyStall.close();
      }
      await new Promise((r) => setImmediate(r));
      assert.deepEqual(unhandled, []);
    });
  }
}

test("R16 P2-1: PinnedDispatcher.destroy() closes a stalled HTTPS proxy TLS handshake", async () => {
  const proxyStall = await startTlsStallServer();
  const pinned = pinnedFor(`https://127.0.0.1:${proxyStall.port}`, {});
  try {
    const settled = pinned.dispatcher
      .request({ origin: originUrl(origin, ""), path: "/destroy", method: "GET" })
      .then(
        () => null,
        (error: Error) => error
      );
    assert.ok(await waitFor(() => proxyStall.state.helloBytes > 0, 3000), "ClientHello sent");
    const startedAt = Date.now();
    await pinned.destroy();
    assert.ok((await settled) instanceof Error, "the request rejects");
    assert.ok(Date.now() - startedAt < 500, `took ${Date.now() - startedAt}ms`);
    await assertProxyClosedPromptly(proxyStall.state, "destroy");
  } finally {
    await pinned.destroy();
    await proxyStall.close();
  }
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(unhandled, []);
});

// ── Codex R16 [P2-3]: uncoded SOCKS5 proxy-hop failures are non-retryable PROXY_UNREACHABLE ──

test("R16 P2-3: uncoded SOCKS5 establishment errors tag PROXY_UNREACHABLE; others do not", () => {
  const tagged = (error: Error) => (tagProxyUnreachable(error) as { code?: string }).code;
  for (const message of [
    "Socket closed",
    "Negotiation error",
    "Socks5 Authentication failed",
    "Received invalid Socks5 initial handshake response",
    "Received invalid Socks5 initial handshake (invalid socks version)",
    "Received invalid Socks5 initial handshake (no accepted authentication type)",
    "Received invalid Socks5 initial handshake (unknown authentication type)",
    "Received invalid Socks5 final handshake response",
  ]) {
    assert.equal(isSocksProxyEstablishmentError(new Error(message)), true, message);
    assert.equal(tagged(new Error(message)), "PROXY_UNREACHABLE", message);
  }
  const destination = new Error("Socks5 proxy rejected connection - HostUnreachable");
  const aborted = Object.assign(new Error("Socket closed"), { name: "AbortError" });
  const timedOut = Object.assign(new Error("Socket closed"), { code: "ETIMEDOUT" });
  for (const error of [destination, aborted, timedOut]) {
    assert.equal(isSocksProxyEstablishmentError(error), false, error.message);
  }
  assert.equal(tagged(destination), undefined);
  assert.equal(tagged(aborted), undefined);
  assert.equal(tagged(timedOut), "ETIMEDOUT");
});

/**
 * Minimal SOCKS5 proxy: `greet` answers (or ends) the greeting; a CONNECT request is tunnelled
 * to 127.0.0.1:<port> unless `reject(atyp)` returns a SOCKS5 reply code.
 */
async function startScriptedSocks(
  greet: (socket: net.Socket) => void,
  reject: (atyp: number) => number | null = () => null
) {
  const state = { accepts: 0, atyps: [] as number[] };
  const sockets = new Set<net.Socket>();
  const track = (socket: net.Socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
  };
  const server = net.createServer((client) => {
    state.accepts += 1;
    track(client);
    client.once("data", () => {
      greet(client);
      client.once("data", (request: Buffer) => {
        const atyp = request[3];
        state.atyps.push(atyp);
        const port = request.readUInt16BE(4 + (atyp === 1 ? 4 : atyp === 4 ? 16 : 1 + request[4]));
        const reply = (code: number) => Buffer.from([5, code, 0, 1, 0, 0, 0, 0, 0, 0]);
        const code = reject(atyp);
        if (code !== null) return void client.end(reply(code));
        const upstream = net.connect({ host: "127.0.0.1", port }, () => {
          client.write(reply(0));
          upstream.pipe(client);
          client.pipe(upstream);
        });
        track(upstream);
        upstream.on("error", () => client.destroy());
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as net.AddressInfo).port;
  const close = () => {
    for (const socket of sockets) socket.destroy();
    return new Promise<void>((resolve) => server.close(() => resolve()));
  };
  return { state, url: `socks5://127.0.0.1:${port}`, close };
}

test("R16 P2-3: SOCKS5 greeting FIN, auth rejection, no acceptable auth method: fail once", async () => {
  const greetingFin = await startScriptedSocks((socket) => socket.end());
  const noAuthMethod = await startScriptedSocks((socket) => socket.write(Buffer.from([5, 0xff])));
  const authProxy = await startSocks5Proxy({ auth: { user: "good", pass: "secret" } });
  const cases: Array<[string, string, () => number]> = [
    ["greeting FIN", greetingFin.url, () => greetingFin.state.accepts],
    ["no acceptable auth method", noAuthMethod.url, () => noAuthMethod.state.accepts],
    [
      "auth rejected",
      `socks5://bad:wrong@127.0.0.1:${authProxy.port}`,
      () => authProxy.connections,
    ],
  ];
  try {
    for (const [label, proxyUrl, accepts] of cases) {
      const { error, dnsCalls } = await failingFetch(
        "https://origin.fixture.test/v1/models",
        proxyUrl,
        { timeoutMs: 3000, retry: { attempts: 3, backoffMs: [10, 10], methods: ["GET"] } }
      );
      assertProxyUnreachableOnce(error, label);
      assert.ok(!`${error.message} ${String(error.cause)}`.includes("wrong"), error.message);
      assert.equal(dnsCalls, 1, label);
      assert.equal(accepts(), 1, `${label}: one SOCKS5 connection`);
    }
    assert.deepEqual(authProxy.records, []);
  } finally {
    await Promise.all([greetingFin.close(), noAuthMethod.close(), authProxy.close()]);
  }
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(unhandled, []);
});

test("R16 P2-3 control: a SOCKS5 HostUnreachable reply for IPv6 still falls back to IPv4", async () => {
  const proxy = await startScriptedSocks(
    (socket) => socket.write(Buffer.from([5, 0])),
    (atyp) => (atyp === 4 ? 4 : null)
  );
  try {
    const response = await safeOutboundFetch(originUrl(origin, "/socks-dual-stack"), {
      guard: "public-only",
      proxyConfig: proxy.url,
      remoteDnsLookup: async () => [v6(V6_1), v4(V4_1)],
      timeoutMs: 5000,
      retry: { attempts: 2, backoffMs: [10], methods: ["GET"] },
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true, path: "/socks-dual-stack" });
    assert.deepEqual(proxy.state.atyps, [4, 1]);
    assert.equal(origin.requests.length, 1);
  } finally {
    await proxy.close();
  }
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(unhandled, []);
});
