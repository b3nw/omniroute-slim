/**
 * Codex round 20: native TLS safety and teardown order of the pinned public-only dispatchers
 * (CONNECT over HTTP/2, HTTP/1.1 HTTPS and plain HTTP proxies, SOCKS5, proxied DoH) and of the
 * direct pinned / single-use dispatchers.
 *
 *  - R20 [P1-1] An abort fired from inside a TLS 'secureConnect' never resets the TCP handle under
 *    that TLS layer synchronously (Node crashes with SIGSEGV); child processes prove no case dies.
 *  - R20 [P2-1] A destination TLS error landing past the deadline / after an abort still resets
 *    the proxy hop on every proxy type, although Node destroys the TLS socket's parent first;
 *    an on-time one surfaces untouched with no reset.
 *  - R20 [P2-2] A DoH abort during a stalled destination TLS handshake resets the proxy hop
 *    before the in-flight TLS socket is torn down (no FIN behind unread bytes).
 *  - R20 [P2-3] A discarded response (retryable status, blocked redirect) resets its dispatcher
 *    before its body is cancelled.
 *  - R20 [P2-4] The direct dispatchers reset a TCP/TLS handshake still in flight on destroy().
 *
 * Local fixtures only: an ephemeral OpenSSL CA installed with `tls.setDefaultCACertificates`
 * (verification is never disabled), loopback proxies behind a TCP relay that can "freeze" (stop
 * reading its client for good, so only an RST closes it), and a TCP server that never answers.
 */
import test, { after, afterEach, before } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import http from "node:http";
import http2 from "node:http2";
import net from "node:net";
import path from "node:path";
import tls from "node:tls";
import { fileURLToPath, pathToFileURL } from "node:url";
import { fetch as undiciFetch, type Dispatcher } from "undici";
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
const { createPinnedDirectDispatcher, createSingleUseDirectDispatcher } =
  await import("../../src/shared/network/dnsPinnedFetch.ts");

type SafeError = InstanceType<typeof SafeOutboundFetchError>;
type CodedError = Error & { code?: string; cause?: unknown };
type ProxyKind = "h2" | "h1-https" | "h1-http" | "socks5";
type PinnedLike = { close: () => Promise<void>; destroy: () => Promise<void> };

const KINDS: ProxyKind[] = ["h2", "h1-https", "h1-http", "socks5"];
const PUBLIC_V4 = "93.184.216.34";
const ORIGIN_HOST = "origin.tw.test";
const DOH_HOST = "doh.tw.test";
const CHILD_ENV = "OMNIROUTE_TLSWRAP_CHILD";
const THIS_FILE = fileURLToPath(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(THIS_FILE), "../..");
const noop = () => {};

const pki = createLeafSet({
  origin: [ORIGIN_HOST, DOH_HOST, "IP:127.0.0.1"],
  bad: ["wrong-host.tw.test"],
  ipProxy: ["IP:127.0.0.1"],
});

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));
const failure = (promise: Promise<unknown>) =>
  promise.then(
    () => null,
    (error: unknown) => error as CodedError
  );
const remoteDnsLookup = async () => [{ address: PUBLIC_V4, family: 4 }];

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

function listenOn(server: net.Server): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve((server.address() as net.AddressInfo).port));
  });
}

/**
 * Run `hook` on every TLS socket undici opens until the restore is called; `beforeConnect` runs
 * first, before the socket exists (so before its ClientHello is written).
 */
function hookTls(
  hook: (socket: tls.TLSSocket, servername: string | undefined) => void,
  beforeConnect: (servername: string | undefined) => void = noop
): () => void {
  const mod = tls as unknown as { connect: (...args: unknown[]) => tls.TLSSocket };
  const original = mod.connect;
  mod.connect = function (this: unknown, ...args: unknown[]) {
    const servername = (args[0] as { servername?: string } | undefined)?.servername;
    beforeConnect(servername);
    const socket = Reflect.apply(original, this, args) as tls.TLSSocket;
    hook(socket, servername);
    return socket;
  };
  return () => {
    mod.connect = original;
  };
}

/** HTTP/2-only HTTPS CONNECT proxy (RFC 7540 §8.3) tunnelling to 127.0.0.1:<port>. */
async function startH2ConnectProxy() {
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
      upstream.pipe(stream);
      stream.pipe(upstream);
    });
    upstream.on("error", () => stream.close(http2.constants.NGHTTP2_CONNECT_ERROR));
    stream.once("close", () => upstream.destroy());
  });
  const port = await listenOn(server);
  return {
    port,
    /** `graceful`: wait for every session to end by itself (a session left open hangs). */
    close: (graceful = false) => {
      if (!graceful) for (const socket of sockets) socket.destroy();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function startProxy(kind: ProxyKind) {
  if (kind === "h2") return startH2ConnectProxy();
  if (kind === "h1-https") return startConnectProxy({ tls: pki.leaves.ipProxy });
  if (kind === "h1-http") return startConnectProxy();
  return startSocks5Proxy();
}

const proxyScheme = (kind: ProxyKind) =>
  kind === "socks5" ? "socks5" : kind === "h1-http" ? "http" : "https";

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

/** A loopback proxy of `kind` behind a freezable relay. */
async function relayedProxy(kind: ProxyKind) {
  const proxy = await startProxy(kind);
  const relay = await startRelay(proxy.port);
  return {
    url: `${proxyScheme(kind)}://127.0.0.1:${relay.port}`,
    relay,
    close: async () => {
      await relay.close();
      await proxy.close();
    },
  };
}

/** Every TCP reset (RST) any socket in this process sends. */
function countResets() {
  const original = net.Socket.prototype.resetAndDestroy;
  const state = { calls: 0 };
  net.Socket.prototype.resetAndDestroy = function (
    this: net.Socket,
    ...args: Parameters<typeof original>
  ) {
    state.calls += 1;
    return original.apply(this, args);
  };
  return Object.assign(state, {
    restore: () => {
      net.Socket.prototype.resetAndDestroy = original;
    },
  });
}

// ── [P1-1] child process: an abort from inside 'secureConnect' ─────────────────────────────

type ChildSpec = { mode: "pinned" | "fetch" | "doh" | "direct"; kind: string; stage: string };

async function runChild(spec: ChildSpec) {
  const unhandled: unknown[] = [];
  const uncaught: unknown[] = [];
  process.on("unhandledRejection", (reason) => unhandled.push(reason));
  process.on("uncaughtException", (error) => uncaught.push(error));
  const resets = countResets();
  clearProxyEnv();
  tls.setDefaultCACertificates([pki.caPem]);
  const origin = await startHttpsFixture(pki.leaves.origin);
  origin.routes.set("/ok", (_req, res) => res.writeHead(200).end("ok"));
  const direct = spec.mode === "direct";
  const kind = spec.kind as ProxyKind;
  const proxy = direct ? null : await startProxy(kind);
  const proxyUrl = proxy ? `${proxyScheme(kind)}://127.0.0.1:${proxy.port}` : "";
  const controller = new AbortController();
  let aborted = 0;
  const restoreTls = hookTls((socket, servername) => {
    const isDestination = direct || servername === ORIGIN_HOST || servername === DOH_HOST;
    if ((spec.stage === "dest") !== isDestination) return;
    socket.once("secureConnect", () => {
      aborted += 1;
      controller.abort();
    });
  });
  let outcome: unknown = null;
  try {
    if (spec.mode === "pinned") {
      const pinned = createPinnedProxyDispatcher({
        proxy: parseActiveProxyUrl(proxyUrl),
        proxyUrl,
        originalHostname: ORIGIN_HOST,
        addresses: [{ address: PUBLIC_V4, family: 4 }],
        attempt: 1,
        signal: controller.signal,
      });
      const originUrl = `https://${ORIGIN_HOST}:${origin.port}`;
      try {
        await pinned.dispatcher.request({ origin: originUrl, path: "/ok", method: "GET" });
      } finally {
        await pinned.close().catch(noop);
      }
    } else if (spec.mode === "fetch") {
      await safeOutboundFetch(`https://${ORIGIN_HOST}:${origin.port}/ok`, {
        guard: "public-only",
        proxyConfig: proxyUrl,
        remoteDnsLookup,
        signal: controller.signal,
        timeoutMs: 5000,
        retry: false,
      });
    } else {
      const pinned: PinnedLike & { dispatcher: Dispatcher } =
        spec.mode === "doh"
          ? createPerCallDohDispatcher(proxyUrl, controller.signal)
          : spec.kind === "pinned_hostname"
            ? createPinnedDirectDispatcher(ORIGIN_HOST, [{ address: "127.0.0.1", family: 4 }])
            : createSingleUseDirectDispatcher();
      // Like `sendPinned`: the abort destroys the dispatcher before undici's own listener runs.
      if (direct) controller.signal.addEventListener("abort", () => void pinned.destroy());
      const directHost = spec.kind === "single_use_literal" ? "127.0.0.1" : ORIGIN_HOST;
      const url =
        spec.mode === "doh"
          ? `https://${DOH_HOST}:${origin.port}/dns-query`
          : `https://${directHost}:${origin.port}/ok`;
      try {
        await undiciFetch(url, {
          method: spec.mode === "doh" ? "POST" : "GET",
          body: spec.mode === "doh" ? new Uint8Array(12) : undefined,
          dispatcher: pinned.dispatcher,
          signal: controller.signal,
        });
      } finally {
        await (direct ? pinned.destroy() : pinned.close()).catch(noop);
      }
    }
  } catch (error) {
    outcome = { name: (error as Error)?.name, code: (error as CodedError)?.code };
  }
  await delay(50);
  restoreTls();
  // A graceful h2 close: a proxy session the reset left behind would hang it.
  if (proxy) await (kind === "h2" ? proxy.close(true) : proxy.close());
  await origin.close();
  resets.restore();
  const report = { aborted, outcome, resetCalls: resets.calls };
  console.log(
    JSON.stringify({ ...report, uncaught: uncaught.length, unhandled: unhandled.length })
  );
  process.exit(0);
}

function spawnChild(spec: ChildSpec) {
  const result = spawnSync(
    process.execPath,
    [
      "--import",
      "tsx/esm",
      "--import",
      pathToFileURL(path.join(REPO_ROOT, "open-sse/utils/setupPolyfill.ts")).href,
      "--import",
      pathToFileURL(path.join(REPO_ROOT, "tests/_setup/isolateDataDir.ts")).href,
      THIS_FILE,
    ],
    {
      cwd: REPO_ROOT,
      // An empty DATA_DIR: isolateDataDir gives the child its own throwaway database.
      env: { ...process.env, [CHILD_ENV]: JSON.stringify(spec), DATA_DIR: "" },
      encoding: "utf8",
      timeout: 30_000,
    }
  );
  const line = (result.stdout ?? "")
    .split("\n")
    .reverse()
    .find((entry) => entry.startsWith("{"));
  return { status: result.status, signal: result.signal, stderr: result.stderr, line };
}

const CHILD_CASES: Array<[string, ChildSpec]> = [
  ["pinned_h1-http_dest", { mode: "pinned", kind: "h1-http", stage: "dest" }],
  ["pinned_socks5_dest", { mode: "pinned", kind: "socks5", stage: "dest" }],
  ["pinned_h2_proxy", { mode: "pinned", kind: "h2", stage: "proxy" }],
  ["pinned_h1-https_proxy", { mode: "pinned", kind: "h1-https", stage: "proxy" }],
  ["fetch_h1-http_dest", { mode: "fetch", kind: "h1-http", stage: "dest" }],
  ["fetch_socks5_dest", { mode: "fetch", kind: "socks5", stage: "dest" }],
  ["fetch_h2_proxy", { mode: "fetch", kind: "h2", stage: "proxy" }],
  ["fetch_h1-https_proxy", { mode: "fetch", kind: "h1-https", stage: "proxy" }],
  ["doh_h2_proxy", { mode: "doh", kind: "h2", stage: "proxy" }],
  ["doh_h1-https_proxy", { mode: "doh", kind: "h1-https", stage: "proxy" }],
  ["direct_pinned_hostname", { mode: "direct", kind: "pinned_hostname", stage: "dest" }],
  ["direct_single_use_literal", { mode: "direct", kind: "single_use_literal", stage: "dest" }],
];

// ── In-process tests ────────────────────────────────────────────────────────────────────────

function registerTests() {
  const ORIGINAL_DEFAULT_CAS = tls.getCACertificates("default");
  const restoreEnv = snapshotEnv(PROXY_ENV_NAMES);
  const unhandled: unknown[] = [];
  const uncaught: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  const onUncaught = (error: unknown) => uncaught.push(error);
  const heldResponses = new Set<http.ServerResponse>();
  const silentSockets = new Set<net.Socket>();
  const silentServer = net.createServer((socket) => {
    silentSockets.add(socket);
    socket.on("error", noop);
    socket.once("close", () => silentSockets.delete(socket));
    socket.pause(); // Never reads, never answers: a blackholed TLS endpoint.
  });
  let silentPort = 0;
  let origin: HttpsFixture;
  let badOrigin: HttpsFixture;
  let resets: ReturnType<typeof countResets>;

  const pinnedVia = (proxyUrl: string, deadline?: number) =>
    createPinnedProxyDispatcher({
      proxy: parseActiveProxyUrl(proxyUrl),
      proxyUrl,
      originalHostname: ORIGIN_HOST,
      addresses: [{ address: PUBLIC_V4, family: 4 }],
      attempt: 1,
      deadline,
    });
  const viaProxy = (proxyUrl: string, url: string, extra: Record<string, unknown> = {}) =>
    safeOutboundFetch(url, {
      guard: "public-only",
      proxyConfig: proxyUrl,
      remoteDnsLookup,
      timeoutMs: 5000,
      retry: false,
      ...extra,
    });
  const dohFetch = (dispatcher: Dispatcher, port: number, signal: AbortSignal) =>
    undiciFetch(`https://${DOH_HOST}:${port}/dns-query`, {
      method: "POST",
      headers: { "content-type": "application/dns-message" },
      body: new Uint8Array(12),
      dispatcher,
      signal,
    });

  before(async () => {
    tls.setDefaultCACertificates([pki.caPem]);
    clearProxyEnv();
    process.on("unhandledRejection", onUnhandled);
    process.on("uncaughtException", onUncaught);
    resets = countResets();
    origin = await startHttpsFixture(pki.leaves.origin);
    badOrigin = await startHttpsFixture(pki.leaves.bad);
    origin.routes.set("/ok", (_req, res) => res.writeHead(200).end("ok"));
    silentPort = await listenOn(silentServer);
  });

  afterEach(() => {
    clearDispatcherCache();
    for (const res of heldResponses) res.destroy();
    heldResponses.clear();
    for (const socket of silentSockets) socket.destroy();
  });

  after(async () => {
    clearDispatcherCache();
    await origin.close();
    await badOrigin.close();
    await new Promise<void>((resolve) => silentServer.close(() => resolve()));
    resets.restore();
    process.off("unhandledRejection", onUnhandled);
    process.off("uncaughtException", onUncaught);
    tls.setDefaultCACertificates(ORIGINAL_DEFAULT_CAS);
    restoreEnv();
    assert.deepEqual(unhandled, [], "no unhandled rejections");
    assert.deepEqual(uncaught, [], "no uncaught exceptions");
  });

  // ── [P1-1] ──
  for (const [label, spec] of CHILD_CASES) {
    test(`R20 P1-1 (${label}): an abort inside 'secureConnect' neither crashes nor leaks`, () => {
      const child = spawnChild(spec);
      assert.equal(child.signal, null, `child killed by ${child.signal}: ${child.stderr}`);
      assert.equal(child.status, 0, child.stderr);
      assert.ok(child.line, `child report missing: ${child.stderr}`);
      const report = JSON.parse(child.line) as {
        aborted: number;
        resetCalls: number;
        uncaught: number;
        unhandled: number;
      };
      assert.ok(report.aborted >= 1, "the abort fired inside 'secureConnect'");
      assert.equal(report.uncaught, 0, "no uncaught exception");
      assert.equal(report.unhandled, 0, "no unhandled rejection");
      assert.ok(report.resetCalls >= 1, `the connection was reset: ${child.line}`);
    });
  }

  // ── [P2-1] ──
  for (const kind of KINDS) {
    test(`R20 P2-1 (${kind}): a late bad-CN destination TLS error resets the hop (pinned + DoH)`, async () => {
      const proxy = await relayedProxy(kind);
      let deadline = 0;
      let stalled = 0;
      const controller = new AbortController();
      const restoreTls = hookTls((socket, servername) => {
        if (servername === ORIGIN_HOST) {
          socket.prependOnceListener("error", () => {
            stalled += 1;
            spinUntil(deadline + 25);
          });
        } else if (servername === DOH_HOST) {
          socket.prependOnceListener("error", () => controller.abort());
        }
      });
      try {
        resets.calls = 0;
        deadline = Date.now() + 300;
        const pinned = pinnedVia(proxy.url, deadline);
        const badUrl = `https://${ORIGIN_HOST}:${badOrigin.port}`;
        const error = await failure(
          pinned.dispatcher.request({ origin: badUrl, path: "/late", method: "GET" })
        );
        assert.equal(stalled, 1, "the TLS error landed past the deadline");
        assert.equal(error?.code, "ETIMEDOUT", error?.message);
        await pinned.close();
        assert.ok(resets.calls >= 1, "the pinned hop was reset, not FIN-closed");
        assert.ok(await waitFor(() => proxy.relay.open.size === 0, 400), "pinned hop closed");

        resets.calls = 0;
        const doh = createPerCallDohDispatcher(proxy.url, controller.signal);
        const dohError = await failure(dohFetch(doh.dispatcher, badOrigin.port, controller.signal));
        assert.equal(dohError?.name, "AbortError", dohError?.message);
        await doh.destroy();
        assert.ok(resets.calls >= 1, "the DoH hop was reset, not FIN-closed");
        assert.ok(await waitFor(() => proxy.relay.open.size === 0, 400), "DoH hop closed");
      } finally {
        restoreTls();
        await proxy.close();
      }
    });

    test(`R20 P2-1 control (${kind}): an on-time bad-CN TLS error surfaces as is, no reset`, async () => {
      const proxy = await relayedProxy(kind);
      try {
        resets.calls = 0;
        const pinned = pinnedVia(proxy.url, Date.now() + 5000);
        const badUrl = `https://${ORIGIN_HOST}:${badOrigin.port}`;
        const error = await failure(
          pinned.dispatcher.request({ origin: badUrl, path: "/on-time", method: "GET" })
        );
        assert.equal(error?.code, "ERR_TLS_CERT_ALTNAME_INVALID", error?.message);
        await pinned.close();
        const controller = new AbortController();
        const doh = createPerCallDohDispatcher(proxy.url, controller.signal);
        const dohError = await failure(dohFetch(doh.dispatcher, badOrigin.port, controller.signal));
        assert.equal(
          (dohError?.cause as CodedError | undefined)?.code,
          "ERR_TLS_CERT_ALTNAME_INVALID"
        );
        await doh.close();
        assert.ok(await waitFor(() => proxy.relay.open.size === 0, 1000), "closed gracefully");
        assert.equal(resets.calls, 0, "a live TLS error never resets the proxy hop");
      } finally {
        await proxy.close();
      }
    });
  }

  // ── [P2-2] ──
  for (const kind of KINDS) {
    test(`R20 P2-2 (${kind}): a DoH abort during stalled destination TLS resets the hop`, async () => {
      const proxy = await relayedProxy(kind);
      const controller = new AbortController();
      let tlsStarted = 0;
      // Frozen before the ClientHello is written: it sits unread, so a FIN would never land.
      const restoreTls = hookTls(noop, (servername) => {
        if (servername !== DOH_HOST) return;
        tlsStarted += 1;
        proxy.relay.freeze();
        setTimeout(() => controller.abort(), 50);
      });
      try {
        resets.calls = 0;
        const doh = createPerCallDohDispatcher(proxy.url, controller.signal);
        const error = await failure(dohFetch(doh.dispatcher, silentPort, controller.signal));
        assert.equal(tlsStarted, 1, "destination TLS started over the tunnel");
        assert.equal(error?.name, "AbortError", error?.message);
        await doh.destroy();
        assert.ok(resets.calls >= 1, "the DoH proxy hop was reset");
        assert.ok(await waitFor(() => proxy.relay.open.size === 0, 400), "stillOpenAt400ms === 0");
      } finally {
        restoreTls();
        await proxy.close();
      }
    });
  }

  // ── [P2-3] ──
  for (const kind of KINDS) {
    test(`R20 P2-3 (${kind}): a streaming 503 retry resets the discarded hop, then recovers`, async () => {
      const proxy = await relayedProxy(kind);
      let hits = 0;
      origin.routes.set(`/r20-503-${kind}`, (_req, res) => {
        hits += 1;
        if (hits > 1) return void res.writeHead(200).end("recovered");
        heldResponses.add(res);
        proxy.relay.freeze(); // The discarded attempt's proxy no longer reads.
        res.writeHead(503, { "content-type": "text/plain" });
        res.write("partial-503-");
      });
      try {
        resets.calls = 0;
        const response = await viaProxy(
          proxy.url,
          `https://${ORIGIN_HOST}:${origin.port}/r20-503-${kind}`,
          {
            retry: { attempts: 2, statusCodes: [503], backoffMs: [10], methods: ["GET"] },
          }
        );
        assert.equal(response.status, 200);
        assert.equal(await response.text(), "recovered");
        assert.equal(hits, 2);
        assert.ok(
          resets.calls >= 1,
          "the discarded attempt's hop was reset before its body cancel"
        );
        assert.ok(await waitFor(() => proxy.relay.open.size === 0, 1000), "every hop closed");
      } finally {
        await proxy.close();
      }
    });

    test(`R20 P2-3 (${kind}): a blocked streaming redirect resets the discarded hop`, async () => {
      const proxy = await relayedProxy(kind);
      origin.routes.set(`/r20-302-${kind}`, (_req, res) => {
        heldResponses.add(res);
        proxy.relay.freeze();
        res.writeHead(302, { location: `https://${ORIGIN_HOST}/elsewhere` });
        res.write("partial-302-");
      });
      try {
        resets.calls = 0;
        const error = await failure(
          viaProxy(proxy.url, `https://${ORIGIN_HOST}:${origin.port}/r20-302-${kind}`)
        );
        assert.ok(
          error instanceof SafeOutboundFetchError,
          `expected SafeOutboundFetchError: ${error}`
        );
        assert.equal((error as SafeError).code, "REDIRECT_BLOCKED", error?.message);
        assert.ok(resets.calls >= 1, "the redirect's hop was reset before its body cancel");
        assert.ok(await waitFor(() => proxy.relay.open.size === 0, 400), "stillOpenAt400ms === 0");
      } finally {
        await proxy.close();
      }
    });
  }

  // ── [P2-4] ──
  const directDispatcher = (variant: string) =>
    variant === "pinned_hostname"
      ? createPinnedDirectDispatcher(ORIGIN_HOST, [{ address: "127.0.0.1", family: 4 }])
      : createSingleUseDirectDispatcher();
  const directHost = (variant: string) =>
    variant === "pinned_hostname" ? ORIGIN_HOST : "127.0.0.1";

  for (const variant of ["pinned_hostname", "single_use_literal"]) {
    test(`R20 P2-4 (${variant}): destroy() resets a direct TLS handshake still in flight`, async () => {
      const clientTls: tls.TLSSocket[] = [];
      const restoreTls = hookTls((socket) => void clientTls.push(socket));
      try {
        resets.calls = 0;
        const pinned = directDispatcher(variant);
        const controller = new AbortController();
        const timer = setTimeout(() => {
          controller.abort();
          void pinned.destroy().catch(noop);
        }, 60);
        const error = await failure(
          undiciFetch(`https://${directHost(variant)}:${silentPort}/stall`, {
            dispatcher: pinned.dispatcher,
            signal: controller.signal,
          })
        );
        clearTimeout(timer);
        assert.equal(error?.name, "AbortError", error?.message);
        await pinned.destroy();
        assert.equal(clientTls.length, 1, "the TLS handshake had started");
        const closed = () => silentSockets.size === 0 && clientTls.every((s) => s.destroyed);
        assert.ok(await waitFor(closed, 500), "client TLS and server TCP closed within 500ms");
        assert.ok(resets.calls >= 1, "the stalled direct connection was reset");
      } finally {
        restoreTls();
      }
    });

    test(`R20 P2-4 control (${variant}): a normal direct HTTPS request closes with no reset`, async () => {
      resets.calls = 0;
      const pinned = directDispatcher(variant);
      const response = await undiciFetch(`https://${directHost(variant)}:${origin.port}/ok`, {
        dispatcher: pinned.dispatcher,
      });
      assert.equal(response.status, 200);
      assert.equal(await response.text(), "ok");
      await pinned.close();
      await delay(20);
      assert.equal(resets.calls, 0, "normal completion never resets");
    });
  }
}

const childSpec = process.env[CHILD_ENV];
if (childSpec) await runChild(JSON.parse(childSpec) as ChildSpec);
else registerTests();
