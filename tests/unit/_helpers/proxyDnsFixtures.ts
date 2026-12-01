/**
 * Local synthetic fixtures for the proxy-aware `public-only` tests: an ephemeral OpenSSL CA and
 * leaf certificates, an HTTPS origin that also serves RFC 8484 DoH, a SOCKS5 proxy and an HTTP
 * CONNECT proxy. Both proxies record what they were asked for (SOCKS5 ATYP + address, CONNECT
 * authority) and then tunnel EVERY destination to 127.0.0.1 on the requested port, so a
 * "public" pinned IP or a `*.fixture.test` name never leaves the machine. No live network, no
 * secrets, and every server tracks its sockets so `close()` leaves nothing behind.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import type { TLSSocket } from "node:tls";

export interface TestPki {
  caPem: string;
  /** Valid for origin.fixture.test and doh.fixture.test. */
  leaf: { key: string; cert: string };
  /** Valid only for other.fixture.test: presenting it for origin.fixture.test must fail. */
  wrongLeaf: { key: string; cert: string };
}

function openssl(args: string[], cwd: string) {
  execFileSync("openssl", args, { cwd, stdio: "pipe" });
}

function issueLeaf(dir: string, name: string, sans: string[]) {
  openssl(
    [
      "req",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:prime256v1",
      "-nodes",
      "-keyout",
      `${name}.key`,
      "-out",
      `${name}.csr`,
      "-subj",
      `/CN=${sans[0].replace(/^IP:/, "")}`,
    ],
    dir
  );
  fs.writeFileSync(
    path.join(dir, `${name}.ext`),
    [
      `subjectAltName=${sans.map((san) => (san.startsWith("IP:") ? san : `DNS:${san}`)).join(",")}`,
      "basicConstraints=critical,CA:FALSE",
      "keyUsage=critical,digitalSignature",
      "extendedKeyUsage=serverAuth",
      "",
    ].join("\n")
  );
  openssl(
    [
      "x509",
      "-req",
      "-in",
      `${name}.csr`,
      "-CA",
      "ca.crt",
      "-CAkey",
      "ca.key",
      "-set_serial",
      String(Date.now() + Math.floor(Math.random() * 1000)),
      "-days",
      "2",
      "-out",
      `${name}.crt`,
      "-extfile",
      `${name}.ext`,
    ],
    dir
  );
  return {
    key: fs.readFileSync(path.join(dir, `${name}.key`), "utf8"),
    cert: fs.readFileSync(path.join(dir, `${name}.crt`), "utf8"),
  };
}

/** Ephemeral CA + leaves, generated with the system openssl in a temp dir that is removed. */
export function createTestPki(): TestPki {
  const { caPem, leaves } = createLeafSet({
    leaf: ["origin.fixture.test", "doh.fixture.test"],
    wrong: ["other.fixture.test"],
  });
  return { caPem, leaf: leaves.leaf, wrongLeaf: leaves.wrong };
}

/** A fresh CA and one leaf per entry; `IP:<addr>` entries become IP SANs, the rest DNS SANs. */
export function createLeafSet<K extends string>(
  sansByLeaf: Record<K, string[]>
): { caPem: string; leaves: Record<K, { key: string; cert: string }> } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-pki-"));
  try {
    openssl(
      [
        "req",
        "-x509",
        "-newkey",
        "ec",
        "-pkeyopt",
        "ec_paramgen_curve:prime256v1",
        "-nodes",
        "-keyout",
        "ca.key",
        "-out",
        "ca.crt",
        "-days",
        "2",
        "-subj",
        "/CN=OmniRoute Synthetic Test CA",
        "-addext",
        "basicConstraints=critical,CA:TRUE",
        "-addext",
        "keyUsage=critical,keyCertSign,cRLSign",
      ],
      dir
    );
    const leaves = {} as Record<K, { key: string; cert: string }>;
    for (const name of Object.keys(sansByLeaf) as K[]) {
      leaves[name] = issueLeaf(dir, name, sansByLeaf[name]);
    }
    return { caPem: fs.readFileSync(path.join(dir, "ca.crt"), "utf8"), leaves };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function trackSockets(server: net.Server) {
  const sockets = new Set<net.Socket>();
  server.on("connection", (socket: net.Socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  return sockets;
}

function listen(server: net.Server, host = "127.0.0.1"): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, host, () => resolve((server.address() as net.AddressInfo).port));
  });
}

function closeServer(server: net.Server, sockets: Set<net.Socket>): Promise<void> {
  for (const socket of sockets) socket.destroy();
  return new Promise((resolve) => server.close(() => resolve()));
}

/** Tunnel `client` to 127.0.0.1:`port`, flushing bytes already read; tracks the upstream. */
function tunnelToLocal(
  client: net.Socket,
  port: number,
  sockets: Set<net.Socket>,
  pending: Buffer,
  onUp: () => void,
  onFail: () => void
) {
  const upstream = net.connect(port, "127.0.0.1");
  sockets.add(upstream);
  upstream.on("close", () => sockets.delete(upstream));
  upstream.on("error", () => {
    onFail();
    client.destroy();
  });
  client.on("close", () => upstream.destroy());
  upstream.on("connect", () => {
    onUp();
    if (pending.length) upstream.write(pending);
    client.pipe(upstream);
    upstream.pipe(client);
  });
}

// ── DNS wire helpers for the DoH fixture ───────────────────────────────────────────────────

function encodeName(name: string): Buffer {
  const parts = name.split(".").filter(Boolean);
  return Buffer.concat([
    ...parts.map((label) => Buffer.concat([Buffer.from([label.length]), Buffer.from(label)])),
    Buffer.from([0]),
  ]);
}

export function ipv6ToBytes(address: string): Buffer {
  const [head, tail] = address.includes("::") ? address.split("::") : [address, undefined];
  const headParts = head ? head.split(":") : [];
  const tailParts = tail !== undefined && tail ? tail.split(":") : [];
  const missing = 8 - headParts.length - tailParts.length;
  const groups = [
    ...headParts,
    ...Array<string>(tail !== undefined ? missing : 0).fill("0"),
    ...tailParts,
  ];
  const out = Buffer.alloc(16);
  groups.forEach((group, index) => out.writeUInt16BE(parseInt(group, 16), index * 2));
  return out;
}

export type DohMode =
  | "ok"
  | "nxdomain"
  | "servfail"
  | "truncated"
  | "http500"
  | "malformed"
  | "wrong-type"
  | "wrong-id"
  | "stall";

export interface DohRecords {
  [name: string]: { A?: string[]; AAAA?: string[]; CNAME?: string };
}

export function buildDnsResponse(query: Buffer, mode: DohMode, records: DohRecords): Buffer {
  const id = query.readUInt16BE(0);
  let pos = 12;
  const labels: string[] = [];
  while (query[pos] !== 0) {
    labels.push(query.subarray(pos + 1, pos + 1 + query[pos]).toString("ascii"));
    pos += 1 + query[pos];
  }
  const questionEnd = pos + 5;
  const qtype = query.readUInt16BE(pos + 1);
  const name = labels.join(".").toLowerCase();
  const answers: Buffer[] = [];
  let owner = name;
  const record = records[name];
  if (record?.CNAME) {
    const target = encodeName(record.CNAME);
    const rr = Buffer.alloc(12);
    rr.writeUInt16BE(0xc00c, 0);
    rr.writeUInt16BE(5, 2);
    rr.writeUInt16BE(1, 4);
    rr.writeUInt32BE(60, 6);
    rr.writeUInt16BE(target.length, 10);
    answers.push(rr, target);
    owner = record.CNAME;
  }
  const values = (qtype === 1 ? records[owner]?.A : records[owner]?.AAAA) ?? [];
  for (const value of values) {
    const rdata =
      qtype === 1 ? Buffer.from(value.split(".").map((part) => Number(part))) : ipv6ToBytes(value);
    const ownerBytes = owner === name ? Buffer.from([0xc0, 0x0c]) : encodeName(owner);
    const rr = Buffer.alloc(10);
    rr.writeUInt16BE(qtype, 0);
    rr.writeUInt16BE(1, 2);
    rr.writeUInt32BE(60, 4);
    rr.writeUInt16BE(rdata.length, 8);
    answers.push(ownerBytes, rr, rdata);
  }
  const answerCount = (record?.CNAME ? 1 : 0) + values.length;
  const header = Buffer.alloc(12);
  header.writeUInt16BE(mode === "wrong-id" ? (id + 1) & 0xffff : id, 0);
  let flags = 0x8180;
  if (mode === "nxdomain") flags |= 3;
  if (mode === "servfail") flags |= 2;
  if (mode === "truncated") flags |= 0x0200;
  header.writeUInt16BE(flags, 2);
  header.writeUInt16BE(1, 4);
  header.writeUInt16BE(mode === "ok" || mode === "wrong-id" ? answerCount : 0, 6);
  const body = Buffer.concat([
    header,
    query.subarray(12, questionEnd),
    ...(mode === "ok" || mode === "wrong-id" ? answers : []),
  ]);
  // A pointer to itself: a compression loop the client must reject.
  if (mode === "malformed") return Buffer.concat([body.subarray(0, 12), Buffer.from([0xc0, 0x0c])]);
  return body;
}

// ── HTTPS origin + DoH ─────────────────────────────────────────────────────────────────────

export interface OriginRequest {
  method: string;
  path: string;
  host: string | undefined;
  servername: string | false | null | undefined;
  headers: http.IncomingHttpHeaders;
}

export interface DohQuery {
  name: string;
  qtype: number;
  servername: string | false | null | undefined;
  contentType: string | undefined;
  accept: string | undefined;
}

export interface HttpsFixture {
  port: number;
  requests: OriginRequest[];
  dohQueries: DohQuery[];
  dohMode: DohMode;
  dohRecords: DohRecords;
  /** Per-path responders; the default answers 200 `{ ok: true, path }`. */
  routes: Map<string, (req: http.IncomingMessage, res: http.ServerResponse) => void>;
  /** Per-query DoH override (e.g. a different answer for A and AAAA); replaces `dohMode`. */
  dohResponder: DohResponder | null;
  close: () => Promise<void>;
}

export type DohResponder = (query: Buffer, qtype: number, res: http.ServerResponse) => void;

export async function startHttpsFixture(tlsCreds: { key: string; cert: string }) {
  const fixture = {
    requests: [] as OriginRequest[],
    dohQueries: [] as DohQuery[],
    dohMode: "ok" as DohMode,
    dohRecords: {} as DohRecords,
    routes: new Map<string, (req: http.IncomingMessage, res: http.ServerResponse) => void>(),
    dohResponder: null as DohResponder | null,
  };
  const server = https.createServer({ ...tlsCreds }, (req, res) => {
    const servername = (req.socket as TLSSocket).servername;
    const url = req.url ?? "/";
    if (url.startsWith("/dns-query")) {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const query = Buffer.concat(chunks);
        let pos = 12;
        const labels: string[] = [];
        while (pos < query.length && query[pos] !== 0) {
          labels.push(query.subarray(pos + 1, pos + 1 + query[pos]).toString("ascii"));
          pos += 1 + query[pos];
        }
        const qtype = query.length >= pos + 3 ? query.readUInt16BE(pos + 1) : 0;
        fixture.dohQueries.push({
          name: labels.join("."),
          qtype,
          servername,
          contentType: req.headers["content-type"],
          accept: req.headers.accept,
        });
        if (fixture.dohResponder) return fixture.dohResponder(query, qtype, res);
        const mode = fixture.dohMode;
        if (mode === "stall") return;
        if (mode === "http500") {
          res.writeHead(500, { "content-type": "text/plain" }).end("boom");
          return;
        }
        const answer = buildDnsResponse(query, mode, fixture.dohRecords);
        res
          .writeHead(200, {
            "content-type": mode === "wrong-type" ? "application/json" : "application/dns-message",
          })
          .end(answer);
      });
      return;
    }
    fixture.requests.push({
      method: req.method ?? "GET",
      path: url,
      host: req.headers.host,
      servername,
      headers: req.headers,
    });
    const route = fixture.routes.get(url.split("?")[0]);
    if (route) return route(req, res);
    req.resume();
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, path: url }));
  });
  const sockets = trackSockets(server);
  server.on("secureConnection", (socket: net.Socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  server.on("tlsClientError", () => {});
  const port = await listen(server);
  return Object.assign(fixture, {
    port,
    close: () => closeServer(server, sockets),
  }) as HttpsFixture;
}

/** Plain-HTTP origin (for IP-literal destinations, which carry no certificate name). */
export async function startHttpOrigin() {
  const requests: Array<{ host: string | undefined; path: string }> = [];
  const server = http.createServer((req, res) => {
    requests.push({ host: req.headers.host, path: req.url ?? "/" });
    req.resume();
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true }));
  });
  const sockets = trackSockets(server);
  const port = await listen(server);
  return { port, requests, close: () => closeServer(server, sockets) };
}

// ── SOCKS5 proxy ───────────────────────────────────────────────────────────────────────────

export interface SocksRecord {
  atyp: number;
  host: string;
  port: number;
  user?: string;
}

export interface SocksFixture {
  port: number;
  url: string;
  records: SocksRecord[];
  /** TCP connections accepted, including bare reachability probes. */
  connections: number;
  close: () => Promise<void>;
}

export async function startSocks5Proxy(
  options: { stall?: "greeting" | "request"; auth?: { user: string; pass: string } } = {}
): Promise<SocksFixture> {
  const state = { records: [] as SocksRecord[], connections: 0 };
  const sockets = new Set<net.Socket>();
  const server = net.createServer((client) => {
    state.connections += 1;
    sockets.add(client);
    client.on("close", () => sockets.delete(client));
    client.on("error", () => {});
    let buf = Buffer.alloc(0);
    let stage: "greeting" | "auth" | "request" | "busy" = "greeting";
    let user: string | undefined;
    const advance = () => {
      if (stage === "greeting") {
        if (buf.length < 2 || buf.length < 2 + buf[1]) return;
        buf = buf.subarray(2 + buf[1]);
        if (options.stall === "greeting") {
          stage = "busy";
          return;
        }
        client.write(Buffer.from([5, options.auth ? 2 : 0]));
        stage = options.auth ? "auth" : "request";
      }
      if (stage === "auth") {
        if (buf.length < 2) return;
        const ulen = buf[1];
        if (buf.length < 3 + ulen || buf.length < 3 + ulen + buf[2 + ulen]) return;
        user = buf.subarray(2, 2 + ulen).toString();
        const plen = buf[2 + ulen];
        const pass = buf.subarray(3 + ulen, 3 + ulen + plen).toString();
        buf = buf.subarray(3 + ulen + plen);
        const ok = user === options.auth?.user && pass === options.auth?.pass;
        client.write(Buffer.from([1, ok ? 0 : 1]));
        if (!ok) return void client.end();
        stage = "request";
      }
      if (stage === "request") {
        if (buf.length < 5) return;
        const atyp = buf[3];
        const addrLen = atyp === 1 ? 4 : atyp === 4 ? 16 : 1 + buf[4];
        if (buf.length < 4 + addrLen + 2) return;
        let host: string;
        if (atyp === 1) host = Array.from(buf.subarray(4, 8)).join(".");
        else if (atyp === 4) {
          const groups: string[] = [];
          for (let i = 0; i < 16; i += 2) groups.push(buf.readUInt16BE(4 + i).toString(16));
          host = new URL(`http://[${groups.join(":")}]/`).hostname.slice(1, -1);
        } else host = buf.subarray(5, 5 + buf[4]).toString("ascii");
        const port = buf.readUInt16BE(4 + addrLen);
        buf = buf.subarray(4 + addrLen + 2);
        state.records.push({ atyp, host, port, ...(user ? { user } : {}) });
        stage = "busy";
        if (options.stall === "request") return;
        const reply = (code: number) =>
          client.write(Buffer.from([5, code, 0, 1, 0, 0, 0, 0, 0, 0]));
        tunnelToLocal(
          client,
          port,
          sockets,
          buf,
          () => reply(0),
          () => reply(5)
        );
      }
    };
    client.on("data", (chunk: Buffer) => {
      if (stage === "busy") return;
      buf = Buffer.concat([buf, chunk]);
      advance();
    });
  });
  const port = await listen(server);
  return Object.assign(state, {
    port,
    url: `socks5://127.0.0.1:${port}`,
    close: () => closeServer(server, sockets),
  }) as SocksFixture;
}

// ── HTTP CONNECT proxy ─────────────────────────────────────────────────────────────────────

export interface ConnectRecord {
  authority: string;
  headers: http.IncomingHttpHeaders;
  /** TLS SNI the client sent to an HTTPS proxy (falsy when it sent none). */
  servername?: string | false | null;
}

export interface ConnectFixture {
  port: number;
  url: string;
  records: ConnectRecord[];
  connections: number;
  /** Status to answer CONNECT with instead of tunnelling (e.g. 403). */
  refuseWith: number | null;
  close: () => Promise<void>;
}

/**
 * HTTP CONNECT proxy; with `tls` it is an HTTPS proxy that also records the client's SNI. It
 * listens on `host` (default 127.0.0.1; e.g. "::1" for an IPv6-literal proxy).
 */
export async function startConnectProxy(
  options: { tls?: { key: string; cert: string }; host?: string } = {}
): Promise<ConnectFixture> {
  const host = options.host ?? "127.0.0.1";
  const state = {
    records: [] as ConnectRecord[],
    connections: 0,
    refuseWith: null as number | null,
  };
  const onRequest = (_req: http.IncomingMessage, res: http.ServerResponse) => {
    res.writeHead(405).end("CONNECT only");
  };
  const server = options.tls
    ? https.createServer({ ...options.tls }, onRequest)
    : http.createServer(onRequest);
  if (options.tls) server.on("tlsClientError", () => {});
  const sockets = trackSockets(server);
  server.on("connection", () => {
    state.connections += 1;
  });
  if (options.tls) {
    server.on("secureConnection", (socket: net.Socket) => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
    });
  }
  server.on("connect", (req: http.IncomingMessage, client: net.Socket, head: Buffer) => {
    const authority = req.url ?? "";
    state.records.push({
      authority,
      headers: req.headers,
      ...(options.tls ? { servername: (client as TLSSocket).servername } : {}),
    });
    client.on("error", () => {});
    if (state.refuseWith) {
      client.end(`HTTP/1.1 ${state.refuseWith} Forbidden\r\nContent-Length: 0\r\n\r\n`);
      return;
    }
    const port = Number(authority.slice(authority.lastIndexOf(":") + 1));
    tunnelToLocal(
      client,
      port,
      sockets,
      head,
      () => client.write("HTTP/1.1 200 Connection Established\r\n\r\n"),
      () => client.end("HTTP/1.1 502 Bad Gateway\r\n\r\n")
    );
  });
  const port = await listen(server, host);
  const urlHost = net.isIPv6(host) ? `[${host}]` : host;
  return Object.assign(state, {
    port,
    url: `${options.tls ? "https" : "http"}://${urlHost}:${port}`,
    close: () => closeServer(server, sockets),
  }) as ConnectFixture;
}

/** Restore helper for the env vars these tests touch. */
export function snapshotEnv(names: string[]) {
  const saved = new Map(names.map((name) => [name, process.env[name]]));
  return () => {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
}

export const PROXY_ENV_NAMES = [
  "HTTPS_PROXY",
  "https_proxy",
  "HTTP_PROXY",
  "http_proxy",
  "ALL_PROXY",
  "all_proxy",
  "NO_PROXY",
  "no_proxy",
  "OMNIROUTE_TRUSTED_PUBLIC_EGRESS_PROXIES",
  "OMNIROUTE_PUBLIC_ONLY_REMOTE_DNS_URL",
  "PROXY_AUTO_SELECT_ENABLED",
];

export function clearProxyEnv() {
  for (const name of PROXY_ENV_NAMES) delete process.env[name];
}
