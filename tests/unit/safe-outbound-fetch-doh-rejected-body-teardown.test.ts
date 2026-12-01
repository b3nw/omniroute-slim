/**
 * Codex round 21 [P2-1]: a proxied DoH lookup that rejects a streaming response (non-200 status,
 * non-DNS content type, declared or streamed oversize body, body read error) resets the failed
 * lookup's dispatcher BEFORE it cancels that body. Cancelling first FIN-destroys the destination
 * TLS socket and the proxy hop under it (h1 HTTPS / plain HTTP CONNECT, SOCKS5), so the reset was
 * skipped and a hop whose peer no longer reads stayed open. The real DnsWireError still surfaces,
 * never a sibling query's AbortError, and a valid lookup closes gracefully with no reset.
 *
 * Local fixtures only: an ephemeral OpenSSL CA installed with `tls.setDefaultCACertificates`
 * (verification is never disabled) and loopback proxies behind a TCP relay that can "freeze"
 * (stop reading its clients for good, so only an RST closes them).
 */
import test, { after, afterEach, before } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import http2 from "node:http2";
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
  startSocks5Proxy,
  type HttpsFixture,
} from "./_helpers/proxyDnsFixtures.ts";

const { createProxiedDohLookup, DnsWireError } =
  await import("../../src/shared/network/safeOutboundProxyPolicy.ts");

type CodedError = Error & { code?: string };
type ProxyKind = "h2" | "h1-https" | "h1-http" | "socks5";
type Scenario = "non200_503" | "wrong_content_type" | "declared_oversize" | "body_overflow";

const KINDS: ProxyKind[] = ["h2", "h1-https", "h1-http", "socks5"];
const DOH_HOST = "doh.rb.test";
const LOOKUP_NAME = "rejected.rb.test";
const PUBLIC_V4 = "93.184.216.34";
const QTYPE_A = 1;
const noop = () => {};

/** Expected `[code, message]` of each rejected response. */
const SCENARIOS: Array<[Scenario, string, string]> = [
  ["non200_503", "EDOHHTTP", "DoH resolver answered HTTP 503"],
  ["wrong_content_type", "EDOHHTTP", "DoH resolver answered with a non-DNS content type"],
  ["declared_oversize", "EBADRESP", "DoH response too large"],
  ["body_overflow", "EBADRESP", "DoH response too large"],
];

const pki = createLeafSet({ doh: [DOH_HOST], ipProxy: ["IP:127.0.0.1"] });

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));
const failure = (promise: Promise<unknown>) =>
  promise.then(
    () => null,
    (error: unknown) => error as CodedError
  );

async function waitFor(check: () => boolean, limitMs = 1000): Promise<boolean> {
  const until = Date.now() + limitMs;
  while (!check() && Date.now() < until) await delay(5);
  return check();
}

function listenOn(server: net.Server): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve((server.address() as net.AddressInfo).port));
  });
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
    close: () => {
      for (const socket of sockets) socket.destroy();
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
    /** Never read from the clients again: a FIN queues behind unread bytes, only an RST closes. */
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

/** Start a streaming rejected response: headers plus part of a body that never completes. */
function writeRejected(res: http.ServerResponse, scenario: Scenario) {
  if (scenario === "non200_503") {
    res.writeHead(503, { "content-type": "text/plain" });
    res.write("partial-503-body");
  } else if (scenario === "wrong_content_type") {
    res.writeHead(200, { "content-type": "text/html" });
    res.write("<html>partial");
  } else if (scenario === "declared_oversize") {
    const headers = { "content-type": "application/dns-message", "content-length": "131072" };
    res.writeHead(200, headers);
    res.write(Buffer.alloc(1024, 0x41));
  } else {
    res.writeHead(200, { "content-type": "application/dns-message" });
    res.write(Buffer.alloc(70 * 1024, 0x42));
  }
}

const validAnswer = (query: Buffer) =>
  buildDnsResponse(query, "ok", { [LOOKUP_NAME]: { A: [PUBLIC_V4] } });

function writeValid(res: http.ServerResponse, query: Buffer) {
  const answer = validAnswer(query);
  const headers = { "content-type": "application/dns-message", "content-length": answer.length };
  res.writeHead(200, headers).end(answer);
}

const unhandled: unknown[] = [];
const uncaught: unknown[] = [];
const onUnhandled = (reason: unknown) => unhandled.push(reason);
const onUncaught = (error: unknown) => uncaught.push(error);
const ORIGINAL_DEFAULT_CAS = tls.getCACertificates("default");
const restoreEnv = snapshotEnv(PROXY_ENV_NAMES);
const heldResponses = new Set<http.ServerResponse>();
let doh: HttpsFixture;
let resets: ReturnType<typeof countResets>;

/** Hold every query until `count` have arrived, then hand them all to `respond` at once. */
function onQueries(
  count: number,
  respond: (batch: Array<{ query: Buffer; qtype: number; res: http.ServerResponse }>) => void
) {
  const batch: Array<{ query: Buffer; qtype: number; res: http.ServerResponse }> = [];
  doh.dohResponder = (query, qtype, res) => {
    heldResponses.add(res);
    batch.push({ query, qtype, res });
    if (batch.length === count) respond(batch);
  };
  return batch;
}

const lookupVia = (proxyUrl: string) =>
  createProxiedDohLookup(new URL(`https://${DOH_HOST}:${doh.port}/dns-query`), proxyUrl);

function assertWireError(error: CodedError | null, code: string, message: string) {
  assert.ok(error instanceof DnsWireError, `expected a DnsWireError, got ${error?.name}`);
  assert.notEqual(error.name, "AbortError");
  assert.equal(error.code, code, error.message);
  assert.equal(error.message, message);
}

before(async () => {
  tls.setDefaultCACertificates([pki.caPem]);
  clearProxyEnv();
  process.on("unhandledRejection", onUnhandled);
  process.on("uncaughtException", onUncaught);
  resets = countResets();
  doh = await startHttpsFixture(pki.leaves.doh);
});

afterEach(() => {
  doh.dohResponder = null;
  for (const res of heldResponses) res.destroy();
  heldResponses.clear();
  assert.deepEqual(unhandled, [], "no unhandled rejections");
  assert.deepEqual(uncaught, [], "no uncaught exceptions");
});

after(async () => {
  await doh.close();
  resets.restore();
  process.off("unhandledRejection", onUnhandled);
  process.off("uncaughtException", onUncaught);
  tls.setDefaultCACertificates(ORIGINAL_DEFAULT_CAS);
  restoreEnv();
});

for (const [scenario, code, message] of SCENARIOS) {
  for (const kind of KINDS) {
    test(`R21 P2-1 (${scenario}, ${kind}): a rejected streaming DoH body is reset, not FIN-closed`, async () => {
      const proxy = await relayedProxy(kind);
      // A answers at once; AAAA's rejected response waits until A's hop has fully closed at the
      // relay, so the rejected response holds the only live hop. Frozen before it is written:
      // the hop's proxy never reads again, so only a reset closes it.
      let isolatedAtFreeze = false;
      onQueries(2, (all) => {
        const a = all.find(({ qtype }) => qtype === QTYPE_A);
        const aaaa = all.find(({ qtype }) => qtype !== QTYPE_A);
        if (!a || !aaaa) return;
        writeValid(a.res, a.query);
        void waitFor(() => proxy.relay.open.size === 1, 2000).then(() => {
          if (aaaa.res.destroyed) return;
          isolatedAtFreeze = proxy.relay.open.size === 1;
          proxy.relay.freeze();
          writeRejected(aaaa.res, scenario);
        });
      });
      try {
        resets.calls = 0;
        const error = await failure(lookupVia(proxy.url)(LOOKUP_NAME));
        assertWireError(error, code, message);
        assert.ok(isolatedAtFreeze, "only the rejected query hop remained open when frozen");
        assert.ok(resets.calls >= 1, `the rejected hop was reset (resetCalls ${resets.calls})`);
        assert.ok(await waitFor(() => proxy.relay.open.size === 0, 200), "stillOpenAt200ms === 0");
      } finally {
        await proxy.close();
      }
    });
  }
}

for (const kind of KINDS) {
  test(`R21 P2-1 (${kind}): simultaneous rejected A + AAAA bodies reset both hops`, async () => {
    const proxy = await relayedProxy(kind);
    const batch = onQueries(2, (all) => {
      proxy.relay.freeze();
      for (const { res } of all) writeRejected(res, "non200_503");
    });
    try {
      resets.calls = 0;
      const error = await failure(lookupVia(proxy.url)(LOOKUP_NAME));
      assert.equal(batch.length, 2, "both queries reached the resolver");
      assertWireError(error, "EDOHHTTP", "DoH resolver answered HTTP 503");
      assert.ok(resets.calls >= 2, `both hops were reset (resetCalls ${resets.calls})`);
      assert.ok(await waitFor(() => proxy.relay.open.size === 0, 200), "stillOpenAt200ms === 0");
    } finally {
      await proxy.close();
    }
  });

  test(`R21 P2-1 (${kind}): a body overflow beside a declared oversize stays a DnsWireError`, async () => {
    const proxy = await relayedProxy(kind);
    onQueries(2, (all) => {
      proxy.relay.freeze();
      for (const { qtype, res } of all) {
        writeRejected(res, qtype === QTYPE_A ? "body_overflow" : "declared_oversize");
      }
    });
    try {
      resets.calls = 0;
      const error = await failure(lookupVia(proxy.url)(LOOKUP_NAME));
      assertWireError(error, "EBADRESP", "DoH response too large");
      assert.ok(resets.calls >= 2, `both hops were reset (resetCalls ${resets.calls})`);
      assert.ok(await waitFor(() => proxy.relay.open.size === 0, 200), "stillOpenAt200ms === 0");
    } finally {
      await proxy.close();
    }
  });

  test(`R21 P2-1 (${kind}): a body read error resets the open sibling hop first`, async () => {
    const proxy = await relayedProxy(kind);
    // A is never answered (its hop stays live); AAAA's body is cut short by the resolver.
    onQueries(2, (all) => {
      const target = all.find(({ qtype }) => qtype !== QTYPE_A);
      if (!target) return;
      const headers = { "content-type": "application/dns-message", "content-length": "512" };
      target.res.writeHead(200, headers);
      target.res.write(Buffer.alloc(100, 0x43), () => target.res.socket?.destroy());
    });
    try {
      resets.calls = 0;
      const error = await failure(lookupVia(proxy.url)(LOOKUP_NAME));
      assert.ok(error, "the lookup failed");
      assert.notEqual(error.name, "AbortError", `the read error surfaced: ${error.message}`);
      assert.ok(resets.calls >= 1, `the sibling hop was reset (resetCalls ${resets.calls})`);
      assert.ok(await waitFor(() => proxy.relay.open.size === 0, 200), "stillOpenAt200ms === 0");
    } finally {
      await proxy.close();
    }
  });

  test(`R21 P2-1 control (${kind}): a valid DoH lookup closes gracefully with no reset`, async () => {
    const proxy = await relayedProxy(kind);
    doh.dohResponder = (query, _qtype, res) => writeValid(res, query);
    try {
      resets.calls = 0;
      const addresses = await lookupVia(proxy.url)(LOOKUP_NAME);
      assert.deepEqual(addresses, [{ address: PUBLIC_V4, family: 4 }]);
      assert.ok(await waitFor(() => proxy.relay.open.size === 0, 200), "stillOpenAt200ms === 0");
      assert.equal(resets.calls, 0, "a valid lookup never resets");
    } finally {
      await proxy.close();
    }
  });
}
