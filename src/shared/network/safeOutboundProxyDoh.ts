import net from "node:net";
import { randomInt } from "node:crypto";
import { Agent, buildConnector, fetch as undiciFetch, type Dispatcher } from "undici";
import { normalizeProxyUrl } from "@omniroute/open-sse/utils/proxyDispatcher.ts";
import {
  bareHostname,
  formatAddressForUrl,
  type DnsLookup,
  type DnsLookupResult,
} from "@/shared/network/dnsPinnedFetch";
import {
  abortError,
  closeTunnelWith,
  createConnectTunnelHop,
  createPendingResetTracker,
  createTrackedConnector,
  destinationPort,
  dropSocket,
  mapProxyHopError,
  openSocksTunnel,
  parseActiveProxyUrl,
  sanitizeProxyError,
  SINGLE_USE_OPTIONS,
  trackUntilClose,
  watchSignals,
  type ConnectorCallback,
  type ConnectorOptions,
  type ParsedActiveProxy,
  type PendingResetTracker,
  type ScheduleReset,
  type TrackedConnector,
} from "@/shared/network/safeOutboundProxyHelpers";
import { holdTunnelTeardown } from "@/shared/network/socketResetTracker";

/**
 * RFC 8484 DNS-over-HTTPS through the active proxy (`safeOutboundProxyPolicy.ts` re-exports the
 * public API). Every lookup owns a single-use dispatcher, so cancelling it (caller abort, lookup
 * deadline, failed sibling query) closes all of ITS proxy sockets at once — including a proxy
 * TCP/TLS handshake or a CONNECT still in flight — without touching the shared, cached
 * `createProxyDispatcher` entry other requests use.
 */

// ── RFC 8484 DNS wire format ───────────────────────────────────────────────────────────────

const DNS_TYPE_A = 1;
const DNS_TYPE_CNAME = 5;
const DNS_TYPE_AAAA = 28;
const DNS_CLASS_IN = 1;
const MAX_DOH_RESPONSE_BYTES = 64 * 1024;
const MAX_NAME_POINTER_HOPS = 32;
const DNS_MESSAGE_TYPE = "application/dns-message";

/** A DNS failure; `code` follows getaddrinfo naming so retry classification is shared. */
export class DnsWireError extends Error {
  code: string;
  constructor(message: string, code = "EBADRESP") {
    super(message);
    this.name = "DnsWireError";
    this.code = code;
  }
}

/** Encode a single-question recursive query. */
export function encodeDnsQuery(id: number, hostname: string, qtype: number): Uint8Array {
  const name = hostname.toLowerCase().replace(/\.$/, "");
  const labels = name.split(".");
  if (!name || name.length > 253) throw new DnsWireError(`Invalid DNS name "${hostname}"`);
  const bytes: number[] = [id >> 8, id & 0xff, 0x01, 0x00, 0, 1, 0, 0, 0, 0, 0, 0];
  for (const label of labels) {
    if (!/^[a-z0-9_-]{1,63}$/.test(label)) {
      throw new DnsWireError(`Invalid DNS name "${hostname}"`);
    }
    bytes.push(label.length, ...Array.from(label, (char) => char.charCodeAt(0)));
  }
  bytes.push(0, qtype >> 8, qtype & 0xff, 0, DNS_CLASS_IN);
  return Uint8Array.from(bytes);
}

function readUint16(buf: Uint8Array, offset: number): number {
  if (offset + 2 > buf.length) throw new DnsWireError("Truncated DNS message");
  return (buf[offset] << 8) | buf[offset + 1];
}

/** Read a (possibly compressed) name; pointer loops and over-long names are rejected. */
function readDnsName(buf: Uint8Array, offset: number): { name: string; next: number } {
  const labels: string[] = [];
  const visited = new Set<number>();
  let pos = offset;
  let next = -1;
  let nameLength = 0;
  for (;;) {
    if (pos >= buf.length) throw new DnsWireError("Truncated DNS name");
    const length = buf[pos];
    if ((length & 0xc0) === 0xc0) {
      const pointer = ((length & 0x3f) << 8) | (buf[pos + 1] ?? 0);
      if (pos + 1 >= buf.length) throw new DnsWireError("Truncated DNS name pointer");
      if (next === -1) next = pos + 2;
      if (visited.has(pointer) || visited.size >= MAX_NAME_POINTER_HOPS || pointer >= buf.length) {
        throw new DnsWireError("DNS name compression loop");
      }
      visited.add(pointer);
      pos = pointer;
      continue;
    }
    if ((length & 0xc0) !== 0) throw new DnsWireError("Unsupported DNS label type");
    if (length === 0) {
      if (next === -1) next = pos + 1;
      return { name: labels.join("."), next };
    }
    if (pos + 1 + length > buf.length) throw new DnsWireError("Truncated DNS label");
    nameLength += length + 1;
    if (nameLength > 255) throw new DnsWireError("DNS name too long");
    labels.push(String.fromCharCode(...buf.subarray(pos + 1, pos + 1 + length)).toLowerCase());
    pos += 1 + length;
  }
}

function formatIpv6(bytes: Uint8Array): string {
  const hextets: string[] = [];
  for (let i = 0; i < 16; i += 2) hextets.push(((bytes[i] << 8) | bytes[i + 1]).toString(16));
  return new URL(`http://[${hextets.join(":")}]/`).hostname.slice(1, -1);
}

/**
 * Parse a DoH answer to `qtype` for `expectedName`, following CNAMEs inside the answer section.
 * Strict: id, QR, opcode, TC, RCODE and the echoed question must all match.
 */
export function parseDnsResponse(
  buf: Uint8Array,
  expectedId: number,
  expectedName: string,
  qtype: number
): string[] {
  if (buf.length < 12) throw new DnsWireError("DNS message shorter than its header");
  const flags = readUint16(buf, 2);
  if (readUint16(buf, 0) !== expectedId) throw new DnsWireError("DNS response id mismatch");
  if ((flags & 0x8000) === 0) throw new DnsWireError("DNS message is not a response");
  if (((flags >> 11) & 0x0f) !== 0) throw new DnsWireError("Unexpected DNS opcode");
  if (flags & 0x0200) throw new DnsWireError("DNS response truncated (TC=1)");
  const rcode = flags & 0x0f;
  if (rcode === 3)
    throw new DnsWireError(`"${expectedName}" does not exist (NXDOMAIN)`, "ENOTFOUND");
  if (rcode === 2) throw new DnsWireError("DNS resolver failure (SERVFAIL)", "ESERVFAIL");
  if (rcode !== 0) throw new DnsWireError(`DNS resolver refused the query (RCODE ${rcode})`);
  if (readUint16(buf, 4) !== 1) throw new DnsWireError("DNS response must echo one question");
  const answerCount = readUint16(buf, 6);

  const name = expectedName.toLowerCase().replace(/\.$/, "");
  const question = readDnsName(buf, 12);
  if (
    question.name !== name ||
    readUint16(buf, question.next) !== qtype ||
    readUint16(buf, question.next + 2) !== DNS_CLASS_IN
  ) {
    throw new DnsWireError("DNS response question does not match the query");
  }

  const records: Array<{ owner: string; type: number; data: string }> = [];
  let pos = question.next + 4;
  for (let i = 0; i < answerCount; i++) {
    const owner = readDnsName(buf, pos);
    pos = owner.next;
    const type = readUint16(buf, pos);
    const rrClass = readUint16(buf, pos + 2);
    const rdLength = readUint16(buf, pos + 8);
    const rdStart = pos + 10;
    if (rdStart + rdLength > buf.length) throw new DnsWireError("Truncated DNS record");
    const rdata = buf.subarray(rdStart, rdStart + rdLength);
    if (rrClass === DNS_CLASS_IN) {
      if (type === DNS_TYPE_CNAME) {
        records.push({ owner: owner.name, type, data: readDnsName(buf, rdStart).name });
      } else if (type === DNS_TYPE_A && type === qtype) {
        if (rdLength !== 4) throw new DnsWireError("Malformed A record");
        records.push({ owner: owner.name, type, data: Array.from(rdata).join(".") });
      } else if (type === DNS_TYPE_AAAA && type === qtype) {
        if (rdLength !== 16) throw new DnsWireError("Malformed AAAA record");
        records.push({ owner: owner.name, type, data: formatIpv6(rdata) });
      }
    }
    pos = rdStart + rdLength;
  }

  const names = new Set([name]);
  for (let hop = 0; hop < 16; hop++) {
    const before = names.size;
    for (const record of records) {
      if (record.type === DNS_TYPE_CNAME && names.has(record.owner)) names.add(record.data);
    }
    if (names.size === before) break;
  }
  return records
    .filter((record) => record.type === qtype && names.has(record.owner))
    .map((record) => record.data);
}

// ── Per-call DoH dispatcher ────────────────────────────────────────────────────────────────

export interface PerCallDohDispatcher {
  dispatcher: Dispatcher;
  /** Normal completion: idle sockets close, signal listeners are removed. */
  close: () => Promise<void>;
  /** Cancellation: every socket of this lookup is destroyed now. Idempotent. */
  destroy: () => Promise<void>;
}

type DohConnect = {
  connect: (rawOptions: unknown, callback: ConnectorCallback) => void;
  cancelAll: (reason: Error) => void;
  /** Normal completion, once the agent has closed. */
  close: () => Promise<void>;
};

/**
 * TLS to the DoH endpoint over an open proxy tunnel. Named endpoints keep SNI + DNS-SAN checks;
 * an IP-literal endpoint gets no SNI and is verified against its IP SAN. The tunnel stays tracked
 * so a cancel during this handshake closes both the TLS socket and the tunnel under it.
 */
function upgradeDohTunnel(
  endpoint: TrackedConnector,
  options: ConnectorOptions,
  tunnel: net.Socket,
  tunnels: Set<net.Socket>,
  signal: AbortSignal,
  callback: ConnectorCallback,
  scheduleReset: ScheduleReset
): void {
  if (signal.aborted) {
    void scheduleReset(tunnel, abortError());
    return callback(abortError(), null);
  }
  if (options.protocol !== "https:") return callback(null, tunnel);
  trackUntilClose(tunnels, tunnel);
  const targetHost = bareHostname(String(options.hostname));
  // A failed TLS handshake destroys the tunnel (and the proxy hop under it) BEFORE its error
  // reaches the callback below: held until that callback knows whether it was aborted.
  const releaseTunnelHold = holdTunnelTeardown(tunnel);
  const onTls = (tlsErr: Error | null, tlsSocket: net.Socket | null) => {
    // Aborted while (or right after) TLS completed or failed: reset the tunnel's proxy hop,
    // never FIN it, once this TLS handshake callback has returned. The reset takes its own
    // hold before the tunnel's is released.
    if (signal.aborted) {
      void scheduleReset(tunnel, abortError(), tlsSocket);
      releaseTunnelHold();
      return callback(abortError(), null);
    }
    releaseTunnelHold();
    if (tlsErr !== null) {
      dropSocket(tunnel);
      return callback(tlsErr, null);
    }
    closeTunnelWith(tlsSocket as net.Socket, tunnel);
    callback(null, tlsSocket as net.Socket);
  };
  try {
    endpoint.connect(
      {
        ...(options as unknown as buildConnector.Options),
        servername: net.isIP(targetHost) === 0 ? targetHost : undefined,
        httpSocket: tunnel,
      },
      onTls as ConnectorCallback
    );
  } catch (error) {
    releaseTunnelHold();
    throw error;
  }
}

/** HTTP / HTTPS proxy: one CONNECT client per DoH connection, so A and AAAA run in parallel. */
function connectDohConnector(
  proxy: ParsedActiveProxy,
  proxyUrl: string,
  signal: AbortSignal,
  endpoint: TrackedConnector,
  resets: PendingResetTracker
): DohConnect {
  const hop = createConnectTunnelHop(proxy, { resetTracker: resets });
  const activeTunnels = new Set<net.Socket>();

  const connect = (rawOptions: unknown, callback: ConnectorCallback) => {
    const options = rawOptions as ConnectorOptions;
    if (signal.aborted) return callback(abortError(), null);
    const targetHost = bareHostname(String(options.hostname));
    // The proxy resolves the DoH host: it is never looked up locally.
    const authority = `${formatAddressForUrl(targetHost)}:${destinationPort(options)}`;
    hop.open(authority, "DoH endpoint", (error, tunnel) => {
      if (error || !tunnel) {
        const cause = error ?? abortError();
        return callback(signal.aborted ? abortError() : mapProxyHopError(cause, proxyUrl), null);
      }
      upgradeDohTunnel(
        endpoint,
        options,
        tunnel,
        activeTunnels,
        signal,
        callback,
        hop.resetTunnelSoon
      );
    });
  };

  return {
    connect,
    cancelAll: (reason) => {
      hop.cancelAll(reason);
      for (const tunnel of activeTunnels) void resets.schedule(tunnel, reason);
    },
    close: () => hop.close(),
  };
}

/** SOCKS5 proxy: the DoH host is sent as a hostname (ATYP 3), never resolved locally. */
function socksDohConnector(
  proxy: ParsedActiveProxy,
  proxyUrl: string,
  signal: AbortSignal,
  endpoint: TrackedConnector,
  resets: PendingResetTracker
): DohConnect {
  const activeSockets = new Set<net.Socket>();
  const pending = new Set<(reason: Error) => void>();

  const connect = (rawOptions: unknown, callback: ConnectorCallback) => {
    const options = rawOptions as ConnectorOptions;
    if (signal.aborted) return callback(abortError(), null);
    const cancel = openSocksTunnel(
      {
        proxy,
        proxyUrl,
        destinationHost: bareHostname(String(options.hostname)),
        destinationPort: destinationPort(options),
        deadline: undefined,
        signals: [signal],
        activeSockets,
        resetTracker: resets,
      },
      (error, tunnel) => {
        pending.delete(cancel);
        if (error || !tunnel) return callback(error ?? abortError(), null);
        upgradeDohTunnel(
          endpoint,
          options,
          tunnel,
          activeSockets,
          signal,
          callback,
          resets.schedule
        );
      }
    );
    pending.add(cancel);
  };

  return {
    connect,
    cancelAll: (reason) => {
      for (const cancel of [...pending]) cancel(reason);
      for (const socket of activeSockets) void resets.schedule(socket, reason);
    },
    close: () => resets.drain(),
  };
}

/**
 * Single-use dispatcher for ONE DoH lookup through `proxyUrl`; `signal` aborting tears it down
 * at once. Validated like the shared dispatcher (ENABLE_SOCKS5_PROXY, URL/port, `?family=`), but
 * never taken from — nor written to — the `createProxyDispatcher` cache.
 */
export function createPerCallDohDispatcher(
  proxyUrl: string,
  signal: AbortSignal
): PerCallDohDispatcher {
  const proxy = parseActiveProxyUrl(normalizeProxyUrl(proxyUrl, "proxy dispatcher"));
  if (!["http:", "https:", "socks5:"].includes(proxy.protocol)) {
    throw new Error(`Unsupported proxy protocol ${proxy.protocol} for DoH`);
  }
  // Deferred resets owed to cancelled tunnels: `close()` / `destroy()` wait for them.
  const resets = createPendingResetTracker();
  // No `signal` here: its own abort listener would destroy an in-flight destination TLS socket
  // (FIN-closing the tunnel under it) before `teardown` resets the proxy hops.
  const endpointConnector = createTrackedConnector(buildConnector({}), { resetTracker: resets });
  const hop =
    proxy.protocol === "socks5:"
      ? socksDohConnector(proxy, proxyUrl, signal, endpointConnector, resets)
      : connectDohConnector(proxy, proxyUrl, signal, endpointConnector, resets);
  const agent = new Agent({ ...SINGLE_USE_OPTIONS, connect: hop.connect as never });
  let tornDown = false;
  // The single cancellation path: proxy hops first (their resets hold every socket under them),
  // then in-flight endpoint TLS; the agent goes only once those resets ran.
  const teardown = (reason: Error) => {
    if (tornDown) return;
    tornDown = true;
    unwatch();
    hop.cancelAll(reason);
    endpointConnector.cancelAll(reason);
    endpointConnector.dispose();
    void resets.drain().then(() => agent.destroy().catch(() => {}));
  };
  const unwatch = watchSignals([signal], () => teardown(abortError()));
  return {
    dispatcher: agent,
    // The agent closes first: over an `h2` proxy its tunnels are streams of the proxy clients'
    // sessions, so those clients may only close once the agent's connections have.
    close: async () => {
      unwatch();
      try {
        await agent.close();
      } finally {
        await resets.drain();
        await hop.close();
        endpointConnector.dispose();
      }
    },
    destroy: async () => {
      teardown(abortError());
      await resets.drain();
      await agent.destroy().catch(() => {});
      await resets.drain();
    },
  };
}

// ── DoH lookup ─────────────────────────────────────────────────────────────────────────────

// Structural types: undici's Response body is a `node:stream/web` ReadableStream, not the DOM one.
type ByteReader = {
  read(): Promise<{ done: boolean; value?: Uint8Array }>;
  cancel(): Promise<void>;
};
type ByteStream = { cancel(): Promise<void>; getReader(): ByteReader };

async function cancelBody(response: { body: ByteStream | null }) {
  try {
    await response.body?.cancel();
  } catch {
    // Already locked or closed.
  }
}

/**
 * Resets the failed lookup's dispatcher (`createProxiedDohLookup`'s `rejectCall`). Cancelling a
 * body or reader FIN-destroys its socket and the proxy hops under it, so a rejected body is only
 * ever cancelled once this has settled.
 */
type OnReject = (cause?: unknown) => Promise<void>;

/** Read at most MAX_DOH_RESPONSE_BYTES; an abort cancels the stream and never yields partial bytes. */
async function readCappedBody(
  body: ByteStream | null,
  signal?: AbortSignal,
  onReject?: OnReject
): Promise<Uint8Array> {
  if (!body) return new Uint8Array(0);
  if (signal?.aborted) {
    await onReject?.();
    await body.cancel().catch(() => {});
    throw abortError();
  }
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  // Cancelling the reader settles a pending read() at once (done: true), checked just below; it
  // waits for the dispatcher's resets (which also settle that read) so it never FINs the socket.
  const onAbort = () =>
    void Promise.resolve(onReject?.())
      .catch(() => {})
      .finally(() => void reader.cancel().catch(() => {}));
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (signal?.aborted) throw abortError();
      if (done || !value) break;
      total += value.byteLength;
      if (total > MAX_DOH_RESPONSE_BYTES) throw new DnsWireError("DoH response too large");
      chunks.push(value);
    }
  } catch (error) {
    // Classified before `onReject` aborts the call signal: an overflow or a read error stays one.
    const abortedBeforeReject = Boolean(signal?.aborted);
    signal?.removeEventListener("abort", onAbort);
    await onReject?.(abortedBeforeReject ? undefined : error);
    await reader.cancel().catch(() => {});
    throw abortedBeforeReject ? abortError() : error;
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

async function queryDoh(
  dohUrl: URL,
  dispatcher: Dispatcher,
  hostname: string,
  qtype: number,
  signal: AbortSignal | undefined,
  proxyUrl: string,
  onReject?: OnReject
): Promise<string[]> {
  if (signal?.aborted) throw abortError();
  const id = randomInt(0, 0x10000);
  const body = encodeDnsQuery(id, hostname, qtype);
  let response: Awaited<ReturnType<typeof undiciFetch>>;
  try {
    response = await undiciFetch(dohUrl.toString(), {
      method: "POST",
      headers: { "content-type": DNS_MESSAGE_TYPE, accept: DNS_MESSAGE_TYPE },
      body,
      redirect: "manual",
      dispatcher,
      signal,
    });
  } catch (error) {
    // The dispatcher torn down by that abort can reject first (ClientDestroyedError): an abort.
    if (signal?.aborted) {
      await onReject?.();
      throw abortError();
    }
    const sanitized = sanitizeProxyError(error, proxyUrl);
    await onReject?.(sanitized);
    throw sanitized;
  }
  // The dispatcher resets this response's sockets first: cancelling its body would FIN them.
  const rejectResponse = async (cause?: unknown) => {
    await onReject?.(cause);
    await cancelBody(response);
  };
  if (signal?.aborted) {
    await rejectResponse();
    throw abortError();
  }
  if (response.status !== 200) {
    const error = new DnsWireError(`DoH resolver answered HTTP ${response.status}`, "EDOHHTTP");
    await rejectResponse(error);
    throw error;
  }
  const contentType = (response.headers.get("content-type") ?? "").split(";")[0].trim();
  if (contentType.toLowerCase() !== DNS_MESSAGE_TYPE) {
    const error = new DnsWireError("DoH resolver answered with a non-DNS content type", "EDOHHTTP");
    await rejectResponse(error);
    throw error;
  }
  const declared = Number(response.headers.get("content-length") ?? "0");
  if (declared > MAX_DOH_RESPONSE_BYTES) {
    const error = new DnsWireError("DoH response too large");
    await rejectResponse(error);
    throw error;
  }
  const payload = await readCappedBody(response.body, signal, onReject);
  return parseDnsResponse(payload, id, hostname, qtype);
}

/**
 * DnsLookup that asks the DoH endpoint for A and AAAA records THROUGH the active proxy, so the
 * destination name never reaches the local resolver. Any failed or empty answer throws. Each
 * call has its own controller and dispatcher: when one query fails (or the caller aborts), the
 * sibling query, any body it is still streaming and every proxy socket of the call close at once.
 */
export function createProxiedDohLookup(dohUrl: URL, proxyUrl: string): DnsLookup {
  return async (hostname, options) => {
    if (options?.signal?.aborted) throw abortError();
    const callController = new AbortController();
    const dohDispatcher = createPerCallDohDispatcher(proxyUrl, callController.signal);
    let rejectPromise: Promise<void> | null = null;
    let primaryError: unknown;
    let hasPrimaryError = false;
    // The one cancellation path, idempotent and reentrant (aborting re-enters it through abort
    // listeners): the abort synchronously resets every proxy hop and in-flight endpoint socket
    // of this call (`teardown` holds them); a rejected body is cancelled only once this settles.
    // The first failure is kept: a sibling query can meanwhile reject with an AbortError.
    const rejectCall = (cause?: unknown): Promise<void> => {
      if (rejectPromise) return rejectPromise;
      if (cause !== undefined) {
        primaryError = cause;
        hasPrimaryError = true;
      }
      let resolveDone: () => void = () => {};
      rejectPromise = new Promise<void>((resolve) => {
        resolveDone = resolve;
      });
      callController.abort();
      void dohDispatcher
        .destroy()
        .catch(() => {})
        .finally(resolveDone);
      return rejectPromise;
    };
    const unwatch = watchSignals([options?.signal], () => void rejectCall());
    let answers: string[][];
    try {
      answers = await Promise.all(
        [DNS_TYPE_A, DNS_TYPE_AAAA].map((qtype) =>
          queryDoh(
            dohUrl,
            dohDispatcher.dispatcher,
            hostname,
            qtype,
            callController.signal,
            proxyUrl,
            rejectCall
          )
        )
      );
    } catch (error) {
      await rejectCall(options?.signal?.aborted ? undefined : error);
      throw options?.signal?.aborted ? abortError() : hasPrimaryError ? primaryError : error;
    } finally {
      unwatch();
    }
    void dohDispatcher.close().catch(() => {});
    const [ipv4, ipv6] = answers;
    const addresses: DnsLookupResult[] = [
      ...ipv4.map((address) => ({ address, family: 4 })),
      ...ipv6.map((address) => ({ address, family: 6 })),
    ];
    if (!addresses.length) {
      throw new DnsWireError(
        `DoH resolver returned no A/AAAA records for "${hostname}"`,
        "ENODATA"
      );
    }
    return addresses;
  };
}
