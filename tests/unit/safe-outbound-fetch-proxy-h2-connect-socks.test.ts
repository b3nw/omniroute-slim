/**
 * Codex rounds 17 and 18: the shared single-use proxy tunnels (`createConnectTunnelHop`,
 * `openSocksTunnel`) under the pinned public-only dispatcher and the proxied DoH lookup.
 *
 *  - R17 [P2-1] An HTTPS proxy that negotiates `h2` hands back CONNECT tunnels that are streams
 *    of the proxy client's own session: the client may only close once its tunnel has.
 *  - R17 [P2-2] A proxy that accepted TCP (or TCP + TLS) but never reads CONNECT only sees a
 *    reset, never a FIN queued behind the unread request: cancelling must reset the hop socket.
 *  - R17 [P2-3] SOCKS_HANDSHAKE_TIMEOUT_MS bounds the TCP connect to a SOCKS5 proxy too.
 *  - R17 [P2-4] A malformed SOCKS5 final reply is a proxy failure, not a destination rejection.
 *  - R18 [P2-1] Cancelling an upgraded `h2` tunnel resets the TCP hop under its session too.
 *  - R18 [P2-2] A SOCKS5 handshake completing past the SOCKS cap (event-loop stall) is refused.
 *  - R18 [P2-3] The SOCKS5 wire handshake is validated strictly (RFC 1928 / RFC 1929).
 *
 * Local fixtures only: an ephemeral OpenSSL CA installed with `tls.setDefaultCACertificates`
 * (verification is never disabled), loopback HTTP/2, HTTP(S) and SOCKS5 proxies, and a stub
 * `net.connect` for one TEST-NET proxy address that never connects.
 */
import test, { after, afterEach, before } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import http2 from "node:http2";
import net from "node:net";
import tls from "node:tls";
import {
  clearProxyEnv,
  createLeafSet,
  PROXY_ENV_NAMES,
  snapshotEnv,
  startConnectProxy,
  startHttpsFixture,
  type HttpsFixture,
} from "./_helpers/proxyDnsFixtures.ts";

const { SafeOutboundFetchError, safeOutboundFetch } =
  await import("../../src/shared/network/safeOutboundFetch.ts");
const { clearDispatcherCache } = await import("../../open-sse/utils/proxyDispatcher.ts");
const {
  createPinnedProxyDispatcher,
  createProxiedDohLookup,
  isSocksProxyEstablishmentError,
  parseActiveProxyUrl,
  tagProxyUnreachable,
} = await import("../../src/shared/network/safeOutboundProxyPolicy.ts");
const { openSocksTunnel } = await import("../../src/shared/network/safeOutboundProxyHelpers.ts");
const { performSocks5ConnectHandshake } =
  await import("../../src/shared/network/socks5WireHandshake.ts");

type SafeError = InstanceType<typeof SafeOutboundFetchError>;

const PUBLIC_V4 = "93.184.216.34";
const PUBLIC_V6 = "2606:2800:220:1:248:1893:25c8:1946";
const STALLED_PROXY_HOST = "192.0.2.1"; // TEST-NET-1: only the stub below ever "connects" to it
const ORIGINAL_DEFAULT_CAS = tls.getCACertificates("default");
const restoreEnv = snapshotEnv([...PROXY_ENV_NAMES, "SOCKS_HANDSHAKE_TIMEOUT_MS"]);
const noop = () => {};

const pki = createLeafSet({
  origin: ["origin.r17.test", "doh.r17.test"],
  ipProxy: ["IP:127.0.0.1"],
});

let origin: HttpsFixture;
const unhandled: unknown[] = [];
const onUnhandled = (reason: unknown) => unhandled.push(reason);
const heldResponses = new Set<http.ServerResponse>();

const remoteDnsLookup = async () => [{ address: PUBLIC_V4, family: 4 }];
const dohUrl = () => new URL(`https://doh.r17.test:${origin.port}/dns-query`);
const originUrl = (path: string) => `https://origin.r17.test:${origin.port}${path}`;

function viaProxy(proxyUrl: string, path: string, extra: Record<string, unknown> = {}) {
  return safeOutboundFetch(originUrl(path), {
    guard: "public-only",
    proxyConfig: proxyUrl,
    remoteDnsLookup,
    timeoutMs: 5000,
    retry: false,
    ...extra,
  });
}

/** A pinned dispatcher to origin.r17.test (PUBLIC_V4) through `proxyUrl`. */
const pinnedVia = (proxyUrl: string) =>
  createPinnedProxyDispatcher({
    proxy: parseActiveProxyUrl(proxyUrl),
    proxyUrl,
    originalHostname: "origin.r17.test",
    addresses: [{ address: PUBLIC_V4, family: 4 }],
    attempt: 1,
  });
const originRequest = (path: string) => ({
  origin: `https://origin.r17.test:${origin.port}`,
  path,
  method: "GET" as const,
});

async function waitFor(check: () => boolean, limitMs = 1000): Promise<boolean> {
  const until = Date.now() + limitMs;
  while (!check() && Date.now() < until) await new Promise((r) => setTimeout(r, 5));
  return check();
}

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

function assertSafeError(error: unknown, code: string): asserts error is SafeError {
  assert.ok(error instanceof SafeOutboundFetchError, `expected SafeOutboundFetchError: ${error}`);
  assert.equal((error as SafeError).code, code, (error as Error).message);
}

const causeCode = (error: SafeError) => (error.cause as { code?: string } | undefined)?.code;

function listenOn(server: net.Server): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve((server.address() as net.AddressInfo).port));
  });
}

/** Proxy-side sockets: every accepted connection until it closes. */
function socketTracker() {
  const open = new Set<net.Socket>();
  const track = (socket: net.Socket) => {
    open.add(socket);
    socket.on("error", noop);
    socket.once("close", () => open.delete(socket));
  };
  return { open, track, destroyAll: () => open.forEach((socket) => socket.destroy()) };
}

/** HTTP/2-only HTTPS CONNECT proxy (RFC 7540 §8.3) tunnelling to 127.0.0.1:<port>. */
async function startH2ConnectProxy(
  options: { stallConnect?: boolean; onTunnel?: () => void } = {}
) {
  const sockets = socketTracker();
  const state = { sessions: 0, connectStreams: 0, tunnels: 0, alpn: [] as unknown[] };
  const server = http2.createSecureServer({ ...pki.leaves.ipProxy, allowHTTP1: false });
  server.on("connection", sockets.track);
  server.on("tlsClientError", noop);
  server.on("session", (session) => {
    state.sessions += 1;
    state.alpn.push(session.alpnProtocol);
    session.on("error", noop);
  });
  server.on("stream", (stream: http2.ServerHttp2Stream, headers: http2.IncomingHttpHeaders) => {
    stream.on("error", noop);
    if (headers[":method"] !== "CONNECT") {
      stream.respond({ ":status": 405 });
      return void stream.end();
    }
    state.connectStreams += 1;
    if (options.stallConnect) return;
    const authority = String(headers[":authority"] ?? "");
    const port = Number(authority.slice(authority.lastIndexOf(":") + 1));
    const upstream = net.connect(port, "127.0.0.1", () => {
      if (stream.destroyed || stream.closed) return void upstream.destroy();
      stream.respond({ ":status": 200 });
      state.tunnels += 1;
      options.onTunnel?.();
      upstream.pipe(stream);
      stream.pipe(upstream);
    });
    sockets.track(upstream);
    upstream.on("error", () => stream.close(http2.constants.NGHTTP2_CONNECT_ERROR));
    stream.on("close", () => upstream.destroy());
  });
  const port = await listenOn(server);
  return {
    url: `https://127.0.0.1:${port}`,
    state,
    open: sockets.open,
    close: () => {
      sockets.destroyAll();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** HTTP(S) proxy that accepts TCP (and completes TLS) but never reads the CONNECT request. */
async function startNeverReadingProxy(useTls: boolean) {
  const sockets = socketTracker();
  const state = { connections: 0, secured: 0 };
  const server: net.Server = useTls
    ? tls.createServer(pki.leaves.ipProxy, (socket) => {
        state.secured += 1;
        socket.on("error", noop);
      })
    : net.createServer(noop);
  server.on("connection", (socket: net.Socket) => {
    state.connections += 1;
    sockets.track(socket);
  });
  server.on("tlsClientError", noop);
  const port = await listenOn(server);
  return {
    url: `${useTls ? "https" : "http"}://127.0.0.1:${port}`,
    state,
    open: sockets.open,
    /** Ready once every expected hop is established (post-TLS for HTTPS) and CONNECT is sent. */
    awaitingConnect: async (hops: number) => {
      assert.ok(
        await waitFor(() => (useTls ? state.secured : state.connections) >= hops, 2000),
        "proxy hop established"
      );
      await delay(30);
    },
    close: () => {
      sockets.destroyAll();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

const GRANT_V4 = [5, 0, 0, 1, 0, 0, 0, 0, 0, 0];

interface SocksScript {
  /** Method-selection reply; default `05 00`, or `05 02` with `auth`. */
  greeting?: number[];
  /** RFC 1929 reply, sent once the username/password request has been read. */
  auth?: number[];
  /** Final reply for the CONNECT request's ATYP, then a tunnel to the origin or EOF. */
  final?: (atyp: number) => { bytes: number[]; tunnel?: boolean };
  /** Send every proxy byte as its own TCP segment. */
  drip?: boolean;
}

/** Scripted SOCKS5 proxy; by default it grants (IPv4 BND.ADDR) and tunnels to the origin. */
async function startScriptedSocks5(script: SocksScript = {}) {
  const sockets = socketTracker();
  const state = { accepts: 0, atyps: [] as number[], credentials: [] as string[] };
  const server = net.createServer((client) => {
    state.accepts += 1;
    sockets.track(client);
    client.setNoDelay(true);
    const next = () => new Promise<Buffer>((resolve) => client.once("data", resolve));
    const send = async (bytes: number[]) => {
      if (!script.drip) return void client.write(Buffer.from(bytes));
      for (const byte of bytes) {
        if (client.destroyed) return;
        client.write(Buffer.from([byte]));
        await delay(2);
      }
    };
    void (async () => {
      await next();
      let request = next(); // Listening before replying: the client answers at once.
      await send(script.greeting ?? (script.auth ? [5, 2] : [5, 0]));
      if (script.auth) {
        const auth = await request;
        const passAt = 3 + auth[1];
        state.credentials.push(`${auth.subarray(2, passAt - 1)}:${auth.subarray(passAt)}`);
        request = next();
        await send(script.auth);
      }
      const atyp = (await request)[3];
      state.atyps.push(atyp);
      const final = script.final?.(atyp) ?? { bytes: GRANT_V4, tunnel: true };
      if (!final.tunnel) {
        await send(final.bytes);
        return void client.end();
      }
      client.pause(); // Destination bytes wait for the pipe below.
      const upstream = net.connect({ host: "127.0.0.1", port: origin.port }, async () => {
        await send(final.bytes);
        upstream.pipe(client);
        client.pipe(upstream);
      });
      sockets.track(upstream);
      upstream.on("error", () => client.destroy());
      client.on("close", () => upstream.destroy());
    })();
  });
  const port = await listenOn(server);
  return {
    url: `socks5://127.0.0.1:${port}`,
    port,
    state,
    close: () => {
      sockets.destroyAll();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

type ConnectTarget = { host?: string; port?: number } | undefined;

/** Route `net.connect` through `wrap` (`connect()` is the real call); returns the restore. */
function patchNetConnect(wrap: (target: ConnectTarget, connect: () => net.Socket) => net.Socket) {
  const netModule = net as unknown as Record<string, unknown>;
  const original = net.connect;
  netModule.connect = function (this: unknown, ...args: unknown[]) {
    return wrap(args[0] as ConnectTarget, () => Reflect.apply(original, this, args));
  };
  return () => void (netModule.connect = original);
}

/** `net.connect` to STALLED_PROXY_HOST:1080 returns a socket that never connects. */
function stallProxyTcpConnect() {
  const stalled: net.Socket[] = [];
  const restore = patchNetConnect((target, connect) => {
    if (target?.host !== STALLED_PROXY_HOST || target.port !== 1080) return connect();
    stalled.push(new net.Socket());
    return stalled[stalled.length - 1];
  });
  return { stalled, restore };
}

/**
 * Stall the event loop (a GC or CPU pause) for `ms` on the 2nd read of each socket to `port` —
 * the final SOCKS5 reply — so the I/O completing the handshake runs before the overdue timer.
 */
function stallSocksReply(port: number, ms: number, onStall: () => void = noop) {
  const state = { stalls: 0 };
  const restore = patchNetConnect((target, connect) => {
    const socket = connect();
    let reads = 0;
    if (target?.port !== port) return socket;
    return socket.on("data", () => {
      if (++reads !== 2) return;
      state.stalls += 1;
      onStall();
      for (const until = Date.now() + ms; Date.now() < until;) {
        // Busy-wait: timers stay overdue until this I/O callback returns.
      }
    });
  });
  return Object.assign(state, { restore });
}

/** Count `net.Socket#resetAndDestroy()` calls (TCP RSTs) until `restore()`. */
function countResets() {
  const original = net.Socket.prototype.resetAndDestroy;
  const counter = {
    calls: 0,
    restore: () => void (net.Socket.prototype.resetAndDestroy = original),
  };
  net.Socket.prototype.resetAndDestroy = function (this: net.Socket) {
    counter.calls += 1;
    return original.call(this);
  };
  return counter;
}

/**
 * HTTP/2 CONNECT proxy behind a TCP relay that stops reading its client sockets as soon as the
 * proxy answers CONNECT 200: a FIN (or RST_STREAM) queued behind unread tunnel bytes never
 * reaches the relay, only a TCP RST closes its client socket.
 */
async function startFrozenH2Relay() {
  const clients = socketTracker();
  const freeze = () => {
    for (const client of clients.open) {
      client.removeAllListeners("data");
      client.pause();
    }
  };
  const h2 = await startH2ConnectProxy({ onTunnel: freeze });
  const h2Port = Number(new URL(h2.url).port);
  const server = net.createServer((client) => {
    clients.track(client);
    const upstream = net.connect(h2Port, "127.0.0.1");
    upstream.on("error", noop);
    client.on("data", (chunk: Buffer) => void upstream.write(chunk));
    upstream.on("data", (chunk: Buffer) => void (client.destroyed || client.write(chunk)));
    client.once("close", () => upstream.destroy());
    upstream.once("close", () => client.end());
  });
  const port = await listenOn(server);
  return {
    url: `https://127.0.0.1:${port}`,
    h2,
    open: clients.open,
    close: async () => {
      clients.destroyAll();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await h2.close();
    },
  };
}

before(async () => {
  tls.setDefaultCACertificates([pki.caPem]);
  clearProxyEnv();
  process.on("unhandledRejection", onUnhandled);
  origin = await startHttpsFixture(pki.leaves.origin);
  origin.dohRecords["origin.r17.test"] = { A: [PUBLIC_V4], AAAA: [PUBLIC_V6] };
  origin.routes.set("/stream", (_req, res) => {
    res.writeHead(200, { "content-type": "text/plain" });
    res.write("chunk1-");
    setTimeout(() => res.end("chunk2"), 60);
  });
  origin.routes.set("/hold", (_req, res) => {
    heldResponses.add(res);
    res.writeHead(200, { "content-type": "text/plain" });
    res.write("chunk1-");
  });
});

afterEach(() => {
  clearDispatcherCache();
  clearProxyEnv();
  for (const res of heldResponses) res.destroy();
  heldResponses.clear();
});

after(async () => {
  clearDispatcherCache();
  await origin.close();
  process.off("unhandledRejection", onUnhandled);
  tls.setDefaultCACertificates(ORIGINAL_DEFAULT_CAS);
  restoreEnv();
  assert.deepEqual(unhandled, [], "no unhandled rejections");
});

// ── [P2-1] HTTP/2 HTTPS proxy ──────────────────────────────────────────────────────────────

test("R17 P2-1: DoH over an h2-only HTTPS proxy resolves, then closes the h2 sessions", async () => {
  const h2 = await startH2ConnectProxy();
  try {
    const addresses = await createProxiedDohLookup(dohUrl(), h2.url)("origin.r17.test");
    assert.deepEqual(addresses, [
      { address: PUBLIC_V4, family: 4 },
      { address: PUBLIC_V6, family: 6 },
    ]);
    assert.ok(h2.state.alpn.length >= 1);
    assert.ok(
      h2.state.alpn.every((protocol) => protocol === "h2"),
      `${h2.state.alpn}`
    );
    assert.ok(h2.state.connectStreams >= 2, `CONNECT streams: ${h2.state.connectStreams}`);
    assert.ok(await waitFor(() => h2.open.size === 0, 500), `${h2.open.size} socket(s) open`);
  } finally {
    await h2.close();
  }
});

test("R17 P2-1: a streamed body over an h2 proxy arrives whole, then the session closes", async () => {
  const h2 = await startH2ConnectProxy();
  try {
    const response = await viaProxy(h2.url, "/stream");
    assert.equal(response.status, 200);
    assert.equal(await response.text(), "chunk1-chunk2");
    assert.deepEqual(h2.state.alpn, ["h2"]);
    assert.equal(h2.state.connectStreams, 1);
    assert.ok(await waitFor(() => h2.open.size === 0, 500), `${h2.open.size} socket(s) open`);
  } finally {
    await h2.close();
  }
});

test("R17 P2-1: aborting a fetch or a DoH lookup mid-CONNECT tears the h2 session down", async () => {
  const h2 = await startH2ConnectProxy({ stallConnect: true });
  try {
    const controller = new AbortController();
    const pending = viaProxy(h2.url, "/never", { signal: controller.signal });
    assert.ok(await waitFor(() => h2.state.connectStreams === 1, 2000), "CONNECT sent");
    controller.abort();
    await assert.rejects(pending, (error: unknown) => error instanceof SafeOutboundFetchError);
    assert.ok(await waitFor(() => h2.open.size === 0, 500), `fetch: ${h2.open.size} open`);

    const lookupController = new AbortController();
    const lookup = createProxiedDohLookup(dohUrl(), h2.url)("origin.r17.test", {
      signal: lookupController.signal,
    });
    assert.ok(await waitFor(() => h2.state.connectStreams === 3, 2000), "DoH CONNECTs sent");
    lookupController.abort();
    await assert.rejects(lookup, (error: Error) => error.name === "AbortError");
    assert.ok(await waitFor(() => h2.open.size === 0, 500), `DoH: ${h2.open.size} open`);
  } finally {
    await h2.close();
  }
});

test("R17 P2-1: PinnedDispatcher.destroy() over an h2 proxy closes the session at once", async () => {
  for (const stallConnect of [true, false]) {
    const h2 = await startH2ConnectProxy({ stallConnect });
    try {
      const pinned = pinnedVia(h2.url);
      const request = pinned.dispatcher.request(originRequest("/hold")).then(
        (response) => {
          response.body.on("error", noop);
          return response;
        },
        (error: unknown) => (error instanceof Error ? error : new Error(String(error)))
      );
      if (stallConnect) {
        assert.ok(await waitFor(() => h2.state.connectStreams === 1, 2000), "CONNECT sent");
      } else {
        // An upgraded tunnel with a response body still streaming over it.
        const response = await request;
        assert.ok(!(response instanceof Error), `request failed: ${response}`);
        assert.equal(response.statusCode, 200);
      }
      await pinned.destroy();
      if (stallConnect) assert.ok((await request) instanceof Error);
      assert.ok(
        await waitFor(() => h2.open.size === 0, 500),
        `stallConnect=${stallConnect}: ${h2.open.size} socket(s) open`
      );
    } finally {
      await h2.close();
    }
  }
});

// ── [P2-2] Never-reading proxy awaiting CONNECT ────────────────────────────────────────────

for (const useTls of [false, true]) {
  const kind = useTls ? "post-TLS HTTPS" : "HTTP";

  test(`R17 P2-2: a fetch timeout on a never-reading ${kind} proxy resets its socket`, async () => {
    const proxy = await startNeverReadingProxy(useTls);
    try {
      const error = await viaProxy(proxy.url, "/p2-timeout", { timeoutMs: 150 }).catch(
        (e: unknown) => e
      );
      assertSafeError(error, "TIMEOUT");
      assert.equal(proxy.state.connections, 1);
      if (useTls) assert.equal(proxy.state.secured, 1, "the proxy TLS handshake completed");
      assert.ok(await waitFor(() => proxy.open.size === 0, 400), `${proxy.open.size} open`);
    } finally {
      await proxy.close();
    }
  });

  test(`R17 P2-2: a caller abort on a never-reading ${kind} proxy resets its socket`, async () => {
    const proxy = await startNeverReadingProxy(useTls);
    try {
      const controller = new AbortController();
      const pending = viaProxy(proxy.url, "/p2-abort", { signal: controller.signal });
      await proxy.awaitingConnect(1);
      controller.abort();
      await assert.rejects(pending, (error: unknown) => error instanceof SafeOutboundFetchError);
      assert.ok(await waitFor(() => proxy.open.size === 0, 400), `${proxy.open.size} open`);
    } finally {
      await proxy.close();
    }
  });

  test(`R17 P2-2: an aborted DoH lookup on a never-reading ${kind} proxy resets both`, async () => {
    const proxy = await startNeverReadingProxy(useTls);
    try {
      const controller = new AbortController();
      const lookup = createProxiedDohLookup(dohUrl(), proxy.url)("origin.r17.test", {
        signal: controller.signal,
      });
      await proxy.awaitingConnect(2);
      controller.abort();
      await assert.rejects(lookup, (error: Error) => error.name === "AbortError");
      assert.ok(await waitFor(() => proxy.open.size === 0, 400), `${proxy.open.size} open`);
    } finally {
      await proxy.close();
    }
  });
}

test("R17 P2-2 control: a streamed body over HTTP and HTTPS CONNECT proxies stays intact", async () => {
  const proxies = [await startConnectProxy(), await startConnectProxy({ tls: pki.leaves.ipProxy })];
  try {
    for (const proxy of proxies) {
      const response = await viaProxy(proxy.url, "/stream");
      assert.equal(await response.text(), "chunk1-chunk2", proxy.url);
      assert.equal(proxy.records.length, 1);
      assert.equal(proxy.records[0].authority, `${PUBLIC_V4}:${origin.port}`);
      const lookup = createProxiedDohLookup(dohUrl(), proxy.url);
      assert.equal((await lookup("origin.r17.test")).length, 2);
    }
  } finally {
    await Promise.all(proxies.map((proxy) => proxy.close()));
  }
});

// ── [P2-3] SOCKS5 proxy TCP connect bounded by SOCKS_HANDSHAKE_TIMEOUT_MS ──────────────────

const STALLED_SOCKS_URL = `socks5://${STALLED_PROXY_HOST}:1080`;

async function withStalledSocks(capMs: number, run: (stalled: net.Socket[]) => Promise<void>) {
  process.env.SOCKS_HANDSHAKE_TIMEOUT_MS = String(capMs);
  const stub = stallProxyTcpConnect();
  try {
    await run(stub.stalled);
  } finally {
    stub.restore();
    delete process.env.SOCKS_HANDSHAKE_TIMEOUT_MS;
  }
}

test("R17 P2-3: a direct DoH lookup fails at the SOCKS cap when TCP never connects", async () => {
  await withStalledSocks(40, async (stalled) => {
    const startedAt = Date.now();
    const error = await createProxiedDohLookup(
      dohUrl(),
      STALLED_SOCKS_URL
    )("origin.r17.test").then(
      () => null,
      (e: unknown) => e as Error & { code?: string }
    );
    const elapsed = Date.now() - startedAt;
    assert.ok(error !== null, "the lookup must reject");
    assert.equal(error.code, "PROXY_UNREACHABLE", error.message);
    assert.ok(elapsed < 200, `settled after ${elapsed}ms`);
    assert.ok(stalled.length >= 1);
    assert.ok(
      stalled.every((socket) => socket.destroyed),
      "stalled sockets destroyed"
    );
  });
});

test("R17 P2-3: safeOutboundFetch DoH fails once at the SOCKS cap, not at the deadline", async () => {
  process.env.OMNIROUTE_PUBLIC_ONLY_REMOTE_DNS_URL = dohUrl().toString();
  await withStalledSocks(40, async () => {
    const startedAt = Date.now();
    const error = await safeOutboundFetch(originUrl("/p2-3"), {
      guard: "public-only",
      proxyConfig: STALLED_SOCKS_URL,
      timeoutMs: 500,
      retry: { attempts: 2, backoffMs: [10], methods: ["GET"] },
    }).catch((e: unknown) => e);
    const elapsed = Date.now() - startedAt;
    assertSafeError(error, "NETWORK_ERROR");
    assert.equal(error.attempts, 1);
    assert.equal(error.isRetryable, false);
    assert.equal(causeCode(error), "PROXY_UNREACHABLE");
    assert.ok(elapsed < 250, `failed after ${elapsed}ms`);
  });
});

test("R17 P2-3: a pinned SOCKS5 tunnel fails once at the SOCKS cap when TCP never connects", async () => {
  await withStalledSocks(40, async (stalled) => {
    const startedAt = Date.now();
    const error = await viaProxy(STALLED_SOCKS_URL, "/p2-3-pinned", {
      timeoutMs: 500,
      retry: { attempts: 2, backoffMs: [10], methods: ["GET"] },
    }).catch((e: unknown) => e);
    const elapsed = Date.now() - startedAt;
    assertSafeError(error, "NETWORK_ERROR");
    assert.equal(error.attempts, 1);
    assert.equal(causeCode(error), "PROXY_UNREACHABLE");
    assert.ok(elapsed < 250, `failed after ${elapsed}ms`);
    assert.ok(stalled.every((socket) => socket.destroyed));
  });
});

test("R17 P2-3 precedence: a caller abort beats the SOCKS cap; a tighter deadline is TIMEOUT", async () => {
  await withStalledSocks(400, async () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 30);
    const startedAt = Date.now();
    const aborted = await createProxiedDohLookup(dohUrl(), STALLED_SOCKS_URL)("origin.r17.test", {
      signal: controller.signal,
    }).then(
      () => null,
      (e: unknown) => e as Error
    );
    assert.equal(aborted?.name, "AbortError");
    assert.ok(Date.now() - startedAt < 200);

    const pinned = await viaProxy(STALLED_SOCKS_URL, "/p2-3-deadline", { timeoutMs: 60 }).catch(
      (e: unknown) => e
    );
    assertSafeError(pinned, "TIMEOUT");

    process.env.OMNIROUTE_PUBLIC_ONLY_REMOTE_DNS_URL = dohUrl().toString();
    const viaDoh = await safeOutboundFetch(originUrl("/p2-3-doh-deadline"), {
      guard: "public-only",
      proxyConfig: STALLED_SOCKS_URL,
      timeoutMs: 60,
      retry: false,
    }).catch((e: unknown) => e);
    assertSafeError(viaDoh, "TIMEOUT");
  });
});

// ── [P2-4] Malformed SOCKS5 final replies ──────────────────────────────────────────────────

test("R17 P2-4: only RFC 1928 rejection names stay destination (retryable) rejections", () => {
  const rejected = (suffix: string): Error & { code?: string } =>
    new Error(`Socks5 proxy rejected connection - ${suffix}`);
  for (const suffix of ["Granted", "undefined", "", "Bogus"]) {
    assert.equal(isSocksProxyEstablishmentError(rejected(suffix)), true, `"${suffix}"`);
  }
  for (const suffix of [
    "Failure",
    "NotAllowed",
    "NetworkUnreachable",
    "HostUnreachable",
    "ConnectionRefused",
    "TTLExpired",
    "CommandNotSupported",
    "AddressNotSupported",
  ]) {
    assert.equal(isSocksProxyEstablishmentError(rejected(suffix)), false, suffix);
    assert.equal(tagProxyUnreachable(rejected(suffix)).code, undefined, suffix);
  }
  assert.equal(isSocksProxyEstablishmentError(new Error("Socks5 Authentication failed")), true);
  const abort = Object.assign(rejected("Granted"), { name: "AbortError" });
  assert.equal(isSocksProxyEstablishmentError(abort), false);
  const timedOut = Object.assign(rejected("undefined"), { code: "ETIMEDOUT" });
  assert.equal(isSocksProxyEstablishmentError(timedOut), false);
  assert.equal(tagProxyUnreachable(timedOut).code, "ETIMEDOUT");
});

// ── R18 [P2-3] Strict RFC 1928 / RFC 1929 wire handshake ──────────────────────────────────

const ZERO6 = [0, 0, 0, 0, 0, 0];
const ends = (bytes: number[]) => () => ({ bytes });
const tunnels = (bytes: number[]) => () => ({ bytes, tunnel: true });
/** Final reply with an IPv6 BND.ADDR (ATYP 4). */
const v6Reply = (rep: number) => [5, rep, 0, 4, ...new Array<number>(18).fill(0)];
const withCredentials = (url: string) => url.replace("socks5://", "socks5://alice:s3cret@");

/** [label, proxy script, send credentials] — each must fail once, non-retryable. */
const MALFORMED_SOCKS: Array<[string, SocksScript, boolean?]> = [
  ["R17: bad VER with REP=0 (04 00)", { final: ends([4, 0, 0, 1, ...ZERO6]) }],
  ["R17: unknown REP 0x99", { final: ends([5, 0x99, 0, 1, ...ZERO6]) }],
  ["bad VER with a valid REP (04 04)", { final: ends([4, 4, 0, 1, ...ZERO6]) }],
  ["non-zero RSV with REP=0", { final: ends([5, 0, 1, 1, ...ZERO6]) }],
  ["non-zero RSV with REP=4", { final: ends([5, 4, 1, 1, ...ZERO6]) }],
  ["REP=0 with ATYP 0x09, then EOF", { final: ends([5, 0, 0, 9, ...ZERO6]) }],
  ["REP=0 with ATYP 0x09, then a tunnel", { final: tunnels([5, 0, 0, 9, 0]) }],
  ["bad greeting VER (04 00)", { greeting: [4, 0] }],
  ["unoffered method (05 02, no credentials)", { greeting: [5, 2] }],
  ["no acceptable method (05 ff)", { greeting: [5, 0xff] }],
  ["bad RFC 1929 VER (02 00)", { auth: [2, 0] }, true],
  ["failed RFC 1929 STATUS (01 01)", { auth: [1, 1] }, true],
  ["truncated grant, then EOF", { final: ends([5, 0, 0, 1, 0, 0]) }],
  ["truncated rejection, then EOF", { final: ends([5, 4, 0, 1]) }],
];

for (const [label, script, credentials] of MALFORMED_SOCKS) {
  test(`R18 P2-3: a malformed SOCKS5 handshake (${label}) fails once`, async () => {
    const socks = await startScriptedSocks5(script);
    try {
      let dnsCalls = 0;
      const url = credentials ? withCredentials(socks.url) : socks.url;
      const error = await viaProxy(url, "/r18-p2-3", {
        remoteDnsLookup: async () => {
          dnsCalls += 1;
          return [{ address: PUBLIC_V4, family: 4 }];
        },
        retry: { attempts: 3, backoffMs: [10, 10], methods: ["GET"] },
      }).catch((e: unknown) => e);
      assertSafeError(error, "NETWORK_ERROR");
      const { attempts, isRetryable } = error;
      const observed = { attempts, isRetryable, cause: causeCode(error), dnsCalls };
      const expected = { attempts: 1, isRetryable: false, cause: "PROXY_UNREACHABLE", dnsCalls: 1 };
      assert.deepEqual(observed, expected, error.message);
      assert.equal(socks.state.accepts, 1);
    } finally {
      await socks.close();
    }
  });
}

const DUAL = [
  { address: PUBLIC_V6, family: 6 },
  { address: PUBLIC_V4, family: 4 },
];
/** An RFC 1928 rejection for the IPv6 attempt only; the IPv4 retry is granted. */
const rejectV6 = (reply: number[]) => (atyp: number) =>
  atyp === 4 ? { bytes: reply } : { bytes: GRANT_V4, tunnel: true };
const DRIP_AUTH: SocksScript = { auth: [1, 0], drip: true };
const DOMAIN_GRANT = [5, 0, 0, 3, 9, ...Buffer.from("localhost"), 0x1f, 0x90];
const UNREACHABLE = [5, 4, 0, 1, ...ZERO6];

/** [label, proxy script, send credentials, DNS answers (dual stack: IPv6 first)] */
const VALID_SOCKS: Array<[string, SocksScript, boolean, typeof DUAL?]> = [
  ["R17: IPv6 HostUnreachable, IPv4 fallback", { final: rejectV6(UNREACHABLE) }, false, DUAL],
  ["IPv6 BND.ADDR rejection, IPv4 fallback", { final: rejectV6(v6Reply(4)) }, false, DUAL],
  ["RFC 1929 username/password", { auth: [1, 0] }, true],
  ["drip: greeting, auth, domain BND.ADDR", { ...DRIP_AUTH, final: tunnels(DOMAIN_GRANT) }, true],
  ["drip: IPv6 BND.ADDR", { drip: true, final: tunnels(v6Reply(0)) }, false],
];

for (const [label, script, credentials, addresses] of VALID_SOCKS) {
  test(`R18 P2-3 control: ${label}`, async () => {
    const socks = await startScriptedSocks5(script);
    try {
      const response = await viaProxy(credentials ? withCredentials(socks.url) : socks.url, "/ok", {
        remoteDnsLookup: async () => addresses ?? [{ address: PUBLIC_V4, family: 4 }],
        retry: { attempts: 2, backoffMs: [10], methods: ["GET"] },
      });
      assert.deepEqual(await response.json(), { ok: true, path: "/ok" });
      assert.deepEqual(socks.state.atyps, addresses ? [4, 1] : [1]);
      assert.deepEqual(socks.state.credentials, credentials ? ["alice:s3cret"] : []);
    } finally {
      await socks.close();
    }
  });
}

test("R18 P2-3: the handshake encodes each ATYP and keeps bytes pipelined after the reply", async () => {
  const payload = "HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nok";
  const requests: Buffer[] = [];
  const server = net.createServer((client) => {
    client.on("error", noop);
    client.once("data", () => {
      client.once("data", (request: Buffer) => {
        requests.push(request);
        client.end(Buffer.concat([Buffer.from(GRANT_V4), Buffer.from(payload)])); // One segment.
      });
      client.write(Buffer.from([5, 0]));
    });
  });
  const port = await listenOn(server);
  const v6 = (...tail: number[]) => [4, ...new Array<number>(16 - tail.length).fill(0), ...tail];
  type Options = Parameters<typeof performSocks5ConnectHandshake>[1];
  const handshake = (socket: net.Socket, options: Options) =>
    new Promise<Error | null>((resolve) => performSocks5ConnectHandshake(socket, options, resolve));
  try {
    for (const [host, address] of [
      ["origin.r18.test", [3, 15, ...Buffer.from("origin.r18.test")]],
      [PUBLIC_V4, [1, 93, 184, 216, 34]],
      ["::1", v6(1)],
      ["::ffff:93.184.216.34", v6(0xff, 0xff, 93, 184, 216, 34)],
      [PUBLIC_V6, [4, ...Buffer.from("26062800022000010248189325c81946", "hex")]],
    ] as Array<[string, number[]]>) {
      const socket = net.connect(port, "127.0.0.1").on("error", noop);
      await once(socket, "connect");
      assert.equal(await handshake(socket, { destinationHost: host, destinationPort: 443 }), null);
      assert.deepEqual([...requests[requests.length - 1]], [5, 1, 0, ...address, 1, 187], host);
      const chunks: Buffer[] = [];
      socket.on("data", (chunk: Buffer) => chunks.push(chunk)).resume();
      await once(socket, "end");
      assert.equal(Buffer.concat(chunks).toString(), payload, `${host}: pipelined bytes kept`);
      socket.destroy();
    }
    for (const invalid of [
      { destinationHost: "", destinationPort: 443 },
      { destinationHost: "a".repeat(256), destinationPort: 443 },
      { destinationHost: PUBLIC_V4, destinationPort: 0 },
      { destinationHost: PUBLIC_V4, destinationPort: 65536 },
      { destinationHost: PUBLIC_V4, destinationPort: 443, password: "p".repeat(256) },
    ]) {
      const error = (await handshake(new net.Socket(), invalid)) as { code?: string } | null;
      assert.equal(error?.code, "PROXY_UNREACHABLE", invalid.destinationHost.slice(0, 20));
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

// ── R18 [P2-2] A SOCKS5 handshake completing past the SOCKS cap ───────────────────────────

/** A granting SOCKS5 proxy whose final reply is read under a 120ms stall, past a 50ms cap. */
async function withLateSocksReply(
  onStall: () => void,
  run: (url: string, stall: { stalls: number }) => Promise<void>
) {
  process.env.SOCKS_HANDSHAKE_TIMEOUT_MS = "50";
  const socks = await startScriptedSocks5();
  const stall = stallSocksReply(socks.port, 120, onStall);
  try {
    await run(socks.url, stall);
  } finally {
    stall.restore();
    delete process.env.SOCKS_HANDSHAKE_TIMEOUT_MS;
    await socks.close();
  }
}

test("R18 P2-2: a SOCKS5 reply read past the SOCKS cap fails as PROXY_UNREACHABLE", async () => {
  await withLateSocksReply(noop, async (url, stall) => {
    const error = await viaProxy(url, "/r18-late", { timeoutMs: 3000 }).catch((e: unknown) => e);
    assertSafeError(error, "NETWORK_ERROR");
    assert.equal(causeCode(error), "PROXY_UNREACHABLE");
    const lookup = createProxiedDohLookup(dohUrl(), url);
    const lookupError = await lookup("origin.r17.test").catch((e: Error & { code?: string }) => e);
    assert.equal((lookupError as { code?: string }).code, "PROXY_UNREACHABLE");
    assert.ok(stall.stalls >= 2, `${stall.stalls} final replies read under the stall`);
  });
});

test("R18 P2-2 precedence: abort, then the request deadline, then the SOCKS cap", async () => {
  for (const [expected, deadlineMs, abortOnStall] of [
    ["PROXY_UNREACHABLE", 3000, false],
    ["ETIMEDOUT", 30, false],
    ["AbortError", 3000, true],
  ] as const) {
    const controller = new AbortController();
    await withLateSocksReply(
      () => abortOnStall && controller.abort(),
      async (url) => {
        const deadline = Date.now() + deadlineMs;
        const error = await new Promise<Error & { code?: string }>((resolve, reject) => {
          const target = { destinationHost: PUBLIC_V4, destinationPort: origin.port, deadline };
          const options = { ...target, proxy: parseActiveProxyUrl(url), proxyUrl: url };
          openSocksTunnel({ ...options, signals: [controller.signal] }, (err, tunnel) => {
            tunnel?.destroy();
            return err ? resolve(err) : reject(new Error("tunnel accepted past the SOCKS cap"));
          });
        });
        assert.equal(abortOnStall ? error.name : error.code, expected, error.message);
      }
    );
  }
});

// ── R18 [P2-1] Cancelling an upgraded h2 tunnel resets the TCP hop under its session ──────

for (const kind of ["fetch timeout (destination TLS)", "PinnedDispatcher.destroy()", "DoH abort"]) {
  test(`R18 P2-1: a ${kind} after an h2 CONNECT 200 resets the proxy hop`, async () => {
    const relay = await startFrozenH2Relay();
    const resets = countResets();
    const tunnelUp = async () => {
      assert.ok(await waitFor(() => relay.h2.state.tunnels >= 1, 2000), "CONNECT 200 sent");
      await delay(50);
    };
    try {
      if (kind === "DoH abort") {
        const controller = new AbortController();
        const lookup = createProxiedDohLookup(dohUrl(), relay.url);
        const pending = lookup("origin.r17.test", { signal: controller.signal });
        await tunnelUp();
        controller.abort();
        await assert.rejects(pending, (error: Error) => error.name === "AbortError");
      } else if (kind === "PinnedDispatcher.destroy()") {
        const pinned = pinnedVia(relay.url);
        const request = pinned.dispatcher.request(originRequest("/hold")).catch((e: unknown) => e);
        await tunnelUp();
        await pinned.destroy();
        assert.ok((await request) instanceof Error);
      } else {
        const error = await viaProxy(relay.url, "/r18", { timeoutMs: 150 }).catch(
          (e: unknown) => e
        );
        assertSafeError(error, "TIMEOUT");
      }
      assert.ok(await waitFor(() => relay.open.size === 0, 400), `${relay.open.size} still open`);
      assert.ok(resets.calls >= 1, "the TCP hop under the h2 session was reset");
    } finally {
      resets.restore();
      await relay.close();
    }
  });
}

test("R18 P2-1 control: a normal h2 completion and close() never reset the proxy hop", async () => {
  const h2 = await startH2ConnectProxy();
  const resets = countResets();
  try {
    assert.equal(await (await viaProxy(h2.url, "/stream")).text(), "chunk1-chunk2");
    const pinned = pinnedVia(h2.url);
    const { body } = await pinned.dispatcher.request(originRequest("/stream"));
    assert.equal(await body.text(), "chunk1-chunk2");
    await pinned.close();
    assert.equal((await createProxiedDohLookup(dohUrl(), h2.url)("origin.r17.test")).length, 2);
    assert.ok(await waitFor(() => h2.open.size === 0, 500), `${h2.open.size} socket(s) open`);
    assert.equal(resets.calls, 0, "a normal close never resets");
  } finally {
    resets.restore();
    await h2.close();
  }
});
