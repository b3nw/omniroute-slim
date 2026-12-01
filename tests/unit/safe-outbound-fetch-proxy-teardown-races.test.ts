/**
 * Codex round 19: teardown races of the pinned public-only proxy tunnels (CONNECT over HTTP/2
 * and HTTP/1.1 HTTPS proxies, SOCKS5) and the proxied DoH dispatcher.
 *
 *  - R19 [P2-1] A deferred reset guards every socket it owns against 'error' at once: an overdue
 *    `h2` CONNECT tunnel (no error listener left) closed right away raises nothing uncaught.
 *  - R19 [P2-2] A graceful `close()` waits for a deferred reset instead of FIN-closing the hop
 *    under it first (pinned and DoH dispatchers).
 *  - R19 [P2-3] A destination TLS error landing past the deadline is the timeout (and resets the
 *    hop); an on-time one still surfaces untouched, with no reset.
 *  - R19 [P2-4] A timeout / caller abort after the tunnel was handed to undici (also mid-body)
 *    resets the proxy hop, so a frozen proxy that no longer reads still sees the close.
 *
 * Local fixtures only: an ephemeral OpenSSL CA installed with `tls.setDefaultCACertificates`
 * (verification is never disabled), loopback HTTP/2, HTTP(S) and SOCKS5 proxies behind a TCP
 * relay that can "freeze" (stop reading its client for good, so only an RST closes it).
 */
import test, { after, afterEach, before } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import http2 from "node:http2";
import net from "node:net";
import tls from "node:tls";
import { Client, fetch as undiciFetch } from "undici";
import {
  clearProxyEnv,
  createLeafSet,
  PROXY_ENV_NAMES,
  snapshotEnv,
  startConnectProxy,
  startHttpsFixture,
  startSocks5Proxy,
  type HttpsFixture,
} from "./_helpers/proxyDnsFixtures.ts";

const { SafeOutboundFetchError, safeOutboundFetch } =
  await import("../../src/shared/network/safeOutboundFetch.ts");
const { clearDispatcherCache } = await import("../../open-sse/utils/proxyDispatcher.ts");
const { createPerCallDohDispatcher, createPinnedProxyDispatcher, parseActiveProxyUrl } =
  await import("../../src/shared/network/safeOutboundProxyPolicy.ts");

type SafeError = InstanceType<typeof SafeOutboundFetchError>;
type CodedError = Error & { code?: string };
type ProxyKind = "h2" | "h1" | "socks5";

const PUBLIC_V4 = "93.184.216.34";
const ORIGINAL_DEFAULT_CAS = tls.getCACertificates("default");
const restoreEnv = snapshotEnv(PROXY_ENV_NAMES);
const noop = () => {};

const pki = createLeafSet({
  origin: ["origin.r19.test", "doh.r19.test"],
  bad: ["wrong-host.r19.test"],
  ipProxy: ["IP:127.0.0.1"],
});

let origin: HttpsFixture;
let badOrigin: HttpsFixture;
let plainOrigin: http.Server;
let plainPort = 0;
let onOriginHit: (() => void) | null = null;
const heldResponses = new Set<http.ServerResponse>();
const unhandled: unknown[] = [];
const uncaught: unknown[] = [];
const onUnhandled = (reason: unknown) => unhandled.push(reason);
const onUncaught = (error: unknown) => uncaught.push(error);

// Every TCP reset (RST) any socket sends.
let resetCalls = 0;
const originalResetAndDestroy = net.Socket.prototype.resetAndDestroy;

const remoteDnsLookup = async () => [{ address: PUBLIC_V4, family: 4 }];
const originUrl = (path: string) => `https://origin.r19.test:${origin.port}${path}`;
const plainUrl = (path: string) => `http://origin.r19.test:${plainPort}${path}`;
const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));
const failure = (promise: Promise<unknown>) =>
  promise.then(
    () => null,
    (error: unknown) => error
  );

function viaProxy(proxyUrl: string, url: string, extra: Record<string, unknown> = {}) {
  return safeOutboundFetch(url, {
    guard: "public-only",
    proxyConfig: proxyUrl,
    remoteDnsLookup,
    timeoutMs: 5000,
    retry: false,
    ...extra,
  });
}

/** A pinned dispatcher to origin.r19.test (PUBLIC_V4) through `proxyUrl`. */
const pinnedVia = (proxyUrl: string, deadline?: number) =>
  createPinnedProxyDispatcher({
    proxy: parseActiveProxyUrl(proxyUrl),
    proxyUrl,
    originalHostname: "origin.r19.test",
    addresses: [{ address: PUBLIC_V4, family: 4 }],
    attempt: 1,
    deadline,
  });

async function waitFor(check: () => boolean, limitMs = 1000): Promise<boolean> {
  const until = Date.now() + limitMs;
  while (!check() && Date.now() < until) await delay(5);
  return check();
}

function spinUntil(epochMs: number) {
  while (Date.now() <= epochMs) {
    // Busy-wait: an event-loop stall, so I/O completes past the deadline before its timer runs.
  }
}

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

/** Run `hook` on each TLS socket undici opens for `servername` until the restore is called. */
function hookTls(servername: string, hook: (socket: tls.TLSSocket) => void): () => void {
  const mod = tls as unknown as { connect: (...args: unknown[]) => tls.TLSSocket };
  const original = mod.connect;
  mod.connect = function (this: unknown, ...args: unknown[]) {
    const socket = Reflect.apply(original, this, args) as tls.TLSSocket;
    if ((args[0] as { servername?: string } | undefined)?.servername === servername) hook(socket);
    return socket;
  };
  return () => {
    mod.connect = original;
  };
}

/**
 * Make every proxy CONNECT settle (HTTP 200) only after `deadline`, as after an event-loop
 * stall: the upgraded tunnel reaches the pinned connector before the overdue timer runs.
 */
function settleConnectPast(deadline: number) {
  type Connect = (this: Client, ...args: unknown[]) => Promise<{ socket: net.Socket }>;
  const proto = Client.prototype as unknown as { connect: Connect };
  const original = proto.connect;
  const seen = { tunnels: [] as string[] };
  proto.connect = function (this: Client, ...args: unknown[]) {
    return original.apply(this, args).then((result) => {
      spinUntil(deadline + 15);
      seen.tunnels.push(result.socket.constructor.name);
      return result;
    });
  };
  return Object.assign(seen, {
    restore: () => {
      proto.connect = original;
    },
  });
}

/** HTTP/2-only HTTPS CONNECT proxy (RFC 7540 §8.3) tunnelling to 127.0.0.1:<port>. */
async function startH2ConnectProxy(onTunnel: () => void) {
  const sockets = new Set<net.Socket>();
  const track = (socket: net.Socket) => {
    sockets.add(socket);
    socket.on("error", noop);
    socket.once("close", () => sockets.delete(socket));
  };
  const server = http2.createSecureServer({ ...pki.leaves.ipProxy, allowHTTP1: false });
  server.on("connection", track);
  server.on("tlsClientError", noop);
  server.on("session", (session) => session.on("error", noop));
  server.on("stream", (stream: http2.ServerHttp2Stream, headers: http2.IncomingHttpHeaders) => {
    stream.on("error", noop);
    const authority = String(headers[":authority"] ?? "");
    const upstream = net.connect(
      Number(authority.slice(authority.lastIndexOf(":") + 1)),
      "127.0.0.1"
    );
    track(upstream);
    upstream.once("connect", () => {
      if (stream.destroyed || stream.closed) return void upstream.destroy();
      stream.respond({ ":status": 200 });
      onTunnel();
      upstream.pipe(stream);
      stream.pipe(upstream);
    });
    upstream.on("error", () => stream.close(http2.constants.NGHTTP2_CONNECT_ERROR));
    stream.once("close", () => upstream.destroy());
  });
  const port = await listenOn(server);
  return {
    port,
    close: () => {
      for (const socket of sockets) socket.destroy();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** TCP relay in front of a proxy; `open` holds its client-side sockets until they close. */
async function startRelay(upstreamPort: number) {
  const open = new Set<net.Socket>();
  const upstreams = new Set<net.Socket>();
  const server = net.createServer((client) => {
    open.add(client);
    client.on("error", noop);
    client.once("close", () => open.delete(client));
    const upstream = net.connect(upstreamPort, "127.0.0.1");
    upstreams.add(upstream);
    upstream.on("error", noop);
    upstream.once("close", () => upstreams.delete(upstream));
    client.on("data", (chunk) => void (!upstream.destroyed && upstream.write(chunk)));
    upstream.on("data", (chunk) => void (!client.destroyed && client.write(chunk)));
    client.once("close", () => upstream.destroy());
    upstream.once("close", () => client.end());
  });
  const port = await listenOn(server);
  return {
    port,
    open,
    /** Never read from the client again: a FIN queues behind unread bytes, only an RST closes. */
    freeze: () => {
      for (const client of open) {
        client.removeAllListeners("data");
        client.pause();
      }
    },
    close: () => {
      for (const socket of [...open, ...upstreams]) socket.destroy();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** A loopback proxy of `kind` behind a freezable relay; `freezeAtConnect` freezes on HTTP 200. */
async function relayedProxy(kind: ProxyKind, options: { freezeAtConnect?: boolean } = {}) {
  let relay: Awaited<ReturnType<typeof startRelay>> | null = null;
  const proxy =
    kind === "h2"
      ? await startH2ConnectProxy(() => {
          if (options.freezeAtConnect) relay?.freeze();
        })
      : kind === "h1"
        ? await startConnectProxy({ tls: pki.leaves.ipProxy })
        : await startSocks5Proxy();
  const started = await startRelay(proxy.port);
  relay = started;
  return {
    url: `${kind === "socks5" ? "socks5" : "https"}://127.0.0.1:${started.port}`,
    relay: started,
    close: async () => {
      await started.close();
      await proxy.close();
    },
  };
}

before(async () => {
  tls.setDefaultCACertificates([pki.caPem]);
  clearProxyEnv();
  process.on("unhandledRejection", onUnhandled);
  process.on("uncaughtException", onUncaught);
  net.Socket.prototype.resetAndDestroy = function (
    this: net.Socket,
    ...args: Parameters<typeof originalResetAndDestroy>
  ) {
    resetCalls += 1;
    return originalResetAndDestroy.apply(this, args);
  };
  origin = await startHttpsFixture(pki.leaves.origin);
  badOrigin = await startHttpsFixture(pki.leaves.bad);
  origin.routes.set("/hold", (req, res) => {
    heldResponses.add(res);
    req.on("data", noop);
    onOriginHit?.();
  });
  origin.routes.set("/stream", (_req, res) => {
    heldResponses.add(res);
    res.writeHead(200, { "content-type": "text/plain" });
    res.write("chunk1-");
  });
  origin.routes.set("/stream-ok", (_req, res) => {
    res.writeHead(200, { "content-type": "text/plain" });
    res.write("chunk1-");
    setTimeout(() => res.end("chunk2"), 30);
  });
  plainOrigin = http.createServer((req, res) => {
    if (req.url === "/hold") return void heldResponses.add(res);
    res.writeHead(200).end("ok");
  });
  plainPort = await listenOn(plainOrigin);
  // Warm-up (module loading, first TLS handshakes) so the timing-sensitive cases below run warm.
  const warm = await relayedProxy("h2");
  try {
    assert.equal(await (await viaProxy(warm.url, originUrl("/stream-ok"))).text(), "chunk1-chunk2");
  } finally {
    await warm.close();
  }
});

afterEach(() => {
  clearDispatcherCache();
  onOriginHit = null;
  for (const res of heldResponses) res.destroy();
  heldResponses.clear();
});

after(async () => {
  clearDispatcherCache();
  await origin.close();
  await badOrigin.close();
  await new Promise<void>((resolve) => plainOrigin.close(() => resolve()));
  net.Socket.prototype.resetAndDestroy = originalResetAndDestroy;
  process.off("unhandledRejection", onUnhandled);
  process.off("uncaughtException", onUncaught);
  tls.setDefaultCACertificates(ORIGINAL_DEFAULT_CAS);
  restoreEnv();
  assert.deepEqual(unhandled, [], "no unhandled rejections");
  assert.deepEqual(uncaught, [], "no uncaught exceptions");
});

// ── [P2-1] + [P2-2] Deferred reset: error guards and the graceful-close barrier ──────────────

test("R19 P2-1/P2-2: overdue h2 CONNECT + immediate close(): no uncaught error, close waits for the RST", async () => {
  const proxy = await relayedProxy("h2");
  const deadline = Date.now() + 250;
  const connect = settleConnectPast(deadline);
  try {
    resetCalls = 0;
    const pinned = pinnedVia(proxy.url, deadline);
    const error = (await failure(
      pinned.dispatcher.request({ origin: plainUrl(""), path: "/ok", method: "GET" })
    )) as CodedError | null;
    assert.deepEqual(connect.tunnels, ["ClientHttp2Stream"], "the CONNECT settled overdue");
    assert.equal(error?.code, "ETIMEDOUT", error?.message);
    const closed = await Promise.race([
      pinned.close().then(() => "closed"),
      delay(1000).then(() => "hung"),
    ]);
    assert.equal(closed, "closed");
    assert.ok(resetCalls >= 1, "close() waited for the deferred reset instead of a FIN");
    assert.ok(await waitFor(() => proxy.relay.open.size === 0, 400), "proxy hop reset");
    await delay(30);
    assert.deepEqual(uncaught, [], "no uncaught ClientDestroyedError / socket error");
  } finally {
    connect.restore();
    await proxy.close();
  }
});

test("R19 P2-1/P2-2: concurrent close() + destroy() after an overdue h2 CONNECT settle cleanly", async () => {
  const proxy = await relayedProxy("h2");
  const deadline = Date.now() + 250;
  const connect = settleConnectPast(deadline);
  try {
    resetCalls = 0;
    const pinned = pinnedVia(proxy.url, deadline);
    const error = (await failure(
      pinned.dispatcher.request({ origin: plainUrl(""), path: "/ok", method: "GET" })
    )) as CodedError | null;
    assert.equal(error?.code, "ETIMEDOUT", error?.message);
    const both = Promise.all([pinned.close().catch(noop), pinned.destroy()]).then(() => "done");
    assert.equal(await Promise.race([both, delay(1000).then(() => "hung")]), "done");
    assert.ok(resetCalls >= 1, "hop reset");
    assert.ok(await waitFor(() => proxy.relay.open.size === 0, 400), "proxy hop closed");
    await delay(30);
    assert.deepEqual(uncaught, []);
  } finally {
    connect.restore();
    await proxy.close();
  }
});

test("R19 P2-2: DoH dispatcher close() after an abort inside DoH TLS waits for the hop reset", async () => {
  const proxy = await relayedProxy("h2");
  const controller = new AbortController();
  let abortedInTls = 0;
  const restoreTls = hookTls("doh.r19.test", (socket) =>
    socket.once("secureConnect", () => {
      abortedInTls += 1;
      controller.abort();
    })
  );
  try {
    resetCalls = 0;
    const doh = createPerCallDohDispatcher(proxy.url, controller.signal);
    const error = (await failure(
      undiciFetch(`https://doh.r19.test:${origin.port}/dns-query`, {
        method: "POST",
        headers: { "content-type": "application/dns-message" },
        body: new Uint8Array(12),
        dispatcher: doh.dispatcher,
        signal: controller.signal,
      })
    )) as Error | null;
    assert.equal(abortedInTls, 1);
    assert.equal(error?.name, "AbortError");
    const closed = doh.close().then(
      () => "closed",
      () => "closed"
    );
    assert.equal(await Promise.race([closed, delay(1000).then(() => "hung")]), "closed");
    assert.ok(resetCalls >= 1, "DoH hop reset (never a FIN)");
    assert.ok(await waitFor(() => proxy.relay.open.size === 0, 400), "DoH proxy hop closed");
    await delay(30);
    assert.deepEqual(uncaught, []);
  } finally {
    restoreTls();
    await proxy.close();
  }
});

// ── [P2-3] Destination TLS error vs the deadline ───────────────────────────────────────────

/** Stall the event loop inside the destination TLS error past `deadline()` (before its timer). */
function stallTlsErrorPast(deadline: () => number) {
  const state = { stalled: 0 };
  const restore = hookTls("origin.r19.test", (socket) =>
    socket.prependOnceListener("error", () => {
      state.stalled += 1;
      spinUntil(deadline() + 20);
    })
  );
  return Object.assign(state, { restore });
}

test("R19 P2-3: a bad-CN destination TLS error past the deadline is ETIMEDOUT and resets the hop", async () => {
  const proxy = await relayedProxy("h2");
  const deadline = Date.now() + 300;
  const stall = stallTlsErrorPast(() => deadline);
  try {
    resetCalls = 0;
    const pinned = pinnedVia(proxy.url, deadline);
    const error = (await failure(
      pinned.dispatcher.request({
        origin: `https://origin.r19.test:${badOrigin.port}`,
        path: "/late",
        method: "GET",
      })
    )) as CodedError | null;
    assert.equal(stall.stalled, 1, "the TLS error landed past the deadline");
    assert.ok(Date.now() > deadline);
    assert.equal(error?.code, "ETIMEDOUT", error?.message);
    await pinned.close();
    assert.ok(resetCalls >= 1, "the hop was reset, not FIN-closed");
    assert.ok(await waitFor(() => proxy.relay.open.size === 0, 400), "proxy hop closed");
  } finally {
    stall.restore();
    await proxy.close();
  }
});

test("R19 P2-3: safeOutboundFetch reports a late destination TLS error as TIMEOUT", async () => {
  const proxy = await relayedProxy("h2");
  let deadline = 0;
  const stall = stallTlsErrorPast(() => deadline);
  try {
    resetCalls = 0;
    deadline = Date.now() + 300;
    const error = await failure(
      viaProxy(proxy.url, `https://origin.r19.test:${badOrigin.port}/late`, { timeoutMs: 300 })
    );
    assert.equal(stall.stalled, 1);
    assertSafeError(error, "TIMEOUT");
    assert.notEqual(causeCode(error), "ERR_TLS_CERT_ALTNAME_INVALID");
    // The ETIMEDOUT can reach the caller before the reset deferred out of the TLS callback ran.
    assert.ok(await waitFor(() => resetCalls >= 1, 400), "the hop was reset");
    assert.ok(await waitFor(() => proxy.relay.open.size === 0, 400), "proxy hop closed");
  } finally {
    stall.restore();
    await proxy.close();
  }
});

test("R19 P2-3 control: an on-time bad-CN TLS error surfaces as is, with no reset", async () => {
  const proxy = await relayedProxy("h2");
  try {
    resetCalls = 0;
    const pinned = pinnedVia(proxy.url, Date.now() + 5000);
    const error = (await failure(
      pinned.dispatcher.request({
        origin: `https://origin.r19.test:${badOrigin.port}`,
        path: "/on-time",
        method: "GET",
      })
    )) as CodedError | null;
    assert.equal(error?.code, "ERR_TLS_CERT_ALTNAME_INVALID", error?.message);
    await pinned.close();
    const fetchError = await failure(
      viaProxy(proxy.url, `https://origin.r19.test:${badOrigin.port}/on-time`)
    );
    assertSafeError(fetchError, "NETWORK_ERROR");
    assert.equal(causeCode(fetchError), "ERR_TLS_CERT_ALTNAME_INVALID");
    assert.ok(await waitFor(() => proxy.relay.open.size === 0, 1000), "closed gracefully");
    assert.equal(resetCalls, 0, "a live TLS error never resets the proxy hop");
  } finally {
    await proxy.close();
  }
});

// ── [P2-4] Post-handoff timeout / abort over a frozen relay ────────────────────────────────

/** `run` fails with TIMEOUT over a frozen relay; the hop is reset and closed within 400ms. */
async function expectFrozenHopReset(
  proxy: Awaited<ReturnType<typeof relayedProxy>>,
  run: () => Promise<unknown>,
  retryable: boolean
) {
  resetCalls = 0;
  const error = await failure(run());
  assertSafeError(error, "TIMEOUT");
  assert.equal(error.isRetryable, retryable);
  assert.ok(resetCalls >= 1, "the frozen proxy hop was reset");
  assert.ok(await waitFor(() => proxy.relay.open.size === 0, 400), "stillOpenAt400ms === 0");
}

test("R19 P2-4 case 1: plain HTTP over an h2 proxy frozen at CONNECT 200, timeout", async () => {
  const proxy = await relayedProxy("h2", { freezeAtConnect: true });
  try {
    await expectFrozenHopReset(
      proxy,
      () => viaProxy(proxy.url, plainUrl("/hold"), { timeoutMs: 150 }),
      true
    );
  } finally {
    await proxy.close();
  }
});

test("R19 P2-4 case 2: plain HTTP over an h2 proxy frozen at CONNECT 200, caller abort", async () => {
  const proxy = await relayedProxy("h2", { freezeAtConnect: true });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 80);
  try {
    await expectFrozenHopReset(
      proxy,
      () => viaProxy(proxy.url, plainUrl("/hold"), { signal: controller.signal }),
      false
    );
  } finally {
    clearTimeout(timer);
    await proxy.close();
  }
});

test("R19 P2-4 case 3: streaming HTTPS POST over an h2 proxy frozen after TLS, timeout", async () => {
  const proxy = await relayedProxy("h2");
  let froze = false;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("chunk-1-"));
      onOriginHit = () => {
        if (froze) return;
        froze = true;
        proxy.relay.freeze();
        // Keep writing bytes the frozen proxy never reads.
        setTimeout(() => controller.enqueue(new Uint8Array(4096).fill(120)), 10);
      };
    },
  });
  try {
    await expectFrozenHopReset(
      proxy,
      () =>
        viaProxy(proxy.url, originUrl("/hold"), {
          method: "POST",
          body,
          duplex: "half",
          timeoutMs: 250,
        }),
      true
    );
    assert.ok(froze, "the relay froze once the origin saw the request");
  } finally {
    await proxy.close();
  }
});

for (const [label, kind] of [
  ["case 4: HTTPS GET over an h2 proxy", "h2"],
  ["case 5: HTTPS GET over an HTTP/1.1 HTTPS proxy", "h1"],
  ["case 7: HTTPS GET over a SOCKS5 proxy", "socks5"],
] as const) {
  test(`R19 P2-4 ${label} frozen right at destination TLS, timeout`, async () => {
    const proxy = await relayedProxy(kind);
    let froze = false;
    const restoreTls = hookTls("origin.r19.test", (socket) =>
      socket.once("secureConnect", () => {
        froze = true;
        proxy.relay.freeze();
      })
    );
    try {
      await expectFrozenHopReset(
        proxy,
        () => viaProxy(proxy.url, originUrl("/hold"), { timeoutMs: 250 }),
        true
      );
      assert.ok(froze, "froze on destination TLS secureConnect");
    } finally {
      restoreTls();
      await proxy.close();
    }
  });
}

for (const kind of ["h2", "h1"] as const) {
  test(`R19 P2-4 case 6 (${kind}): a caller abort mid-body over a frozen relay resets the hop`, async () => {
    const proxy = await relayedProxy(kind);
    const controller = new AbortController();
    try {
      resetCalls = 0;
      const response = await viaProxy(proxy.url, originUrl("/stream"), {
        signal: controller.signal,
      });
      assert.equal(response.status, 200);
      const reader = (response.body as ReadableStream<Uint8Array>).getReader();
      const first = await reader.read();
      assert.equal(new TextDecoder().decode(first.value), "chunk1-");
      proxy.relay.freeze();
      controller.abort();
      assert.ok((await failure(reader.read())) instanceof Error, "the body read rejects");
      // The read rejects on a microtask; the reset is deferred out of the abort (setImmediate).
      assert.ok(await waitFor(() => resetCalls >= 1, 400), "the hop under the body was reset");
      assert.ok(await waitFor(() => proxy.relay.open.size === 0, 400), "stillOpenAt400ms === 0");
    } finally {
      await proxy.close();
    }
  });
}

for (const kind of ["h2", "h1", "socks5"] as const) {
  test(`R19 P2-4 control (${kind}): a streamed body read to EOF closes the hop with no reset`, async () => {
    const proxy = await relayedProxy(kind);
    try {
      resetCalls = 0;
      const response = await viaProxy(proxy.url, originUrl("/stream-ok"));
      assert.equal(response.status, 200);
      assert.equal(await response.text(), "chunk1-chunk2");
      assert.ok(await waitFor(() => proxy.relay.open.size === 0, 1000), "closed after the body");
      assert.equal(resetCalls, 0, "normal completion never resets");
    } finally {
      await proxy.close();
    }
  });
}
