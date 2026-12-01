import net from "node:net";
import type { Duplex } from "node:stream";
import { Client, type buildConnector } from "undici";
import {
  buildSocksFamilySocketOptions,
  resolveSocksHandshakeTimeoutMs,
} from "@omniroute/open-sse/utils/socksConnectorWithFamily.ts";
import {
  bareHostname,
  formatAddressForUrl,
  type DnsLookupResult,
} from "@/shared/network/dnsPinnedFetch";
import {
  abortError,
  buildTcpFirstTlsConnector,
  createPendingResetTracker,
  createTrackedConnector,
  dropSocket,
  isSocketPendingReset,
  linkBackingSocket,
  resetSocketSoon,
  resolveBackingSocket,
  SINGLE_USE_OPTIONS,
  trackUntilClose,
  watchSignals,
  type ConnectorOptions,
  type PendingResetTracker,
  type ScheduleReset,
} from "@/shared/network/socketResetTracker";
import { performSocks5ConnectHandshake } from "@/shared/network/socks5WireHandshake";

/**
 * Helpers shared by the public-only proxy policy and its DoH lookup (`safeOutboundProxyPolicy.ts`
 * re-exports the public ones): proxy URL parsing, error redaction / tagging, the per-attempt
 * pinned-address choice, the cancellation primitives every proxy connector uses, and the ONE
 * CONNECT-tunnel and SOCKS5-tunnel implementation both the pinned dispatcher and DoH run on.
 */

// ── Active proxy parsing ───────────────────────────────────────────────────────────────────

/** Port written in the raw URL (kept even when it is the scheme default, which URL drops). */
export function explicitPortOf(raw: string): string | null {
  const schemeEnd = raw.indexOf("://");
  if (schemeEnd === -1) return null;
  const rest = raw.slice(schemeEnd + 3);
  const end = rest.search(/[/?#]/);
  const authority = end === -1 ? rest : rest.slice(0, end);
  const hostPort = authority.slice(authority.lastIndexOf("@") + 1);
  const match = /:(\d{1,5})$/.exec(hostPort);
  if (!match) return null;
  const port = Number(match[1]);
  return port >= 1 && port <= 65535 ? String(port) : null;
}

/** Same defaults as `proxyDispatcher.ts`. */
export function defaultProxyPort(protocol: string): string {
  if (protocol === "https:") return "443";
  if (protocol === "socks5:") return "1080";
  return "8080";
}

export interface ParsedActiveProxy {
  protocol: string;
  hostname: string;
  port: number;
  username: string;
  password: string;
  family: 4 | 6 | null;
  familyDirective: 4 | 6 | null;
  cleanOrigin: string;
}

function decodeCredential(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** Split a normalized proxy URL (as `proxyConfigToUrl` builds it) into connect parameters. */
export function parseActiveProxyUrl(proxyUrl: string): ParsedActiveProxy {
  const familyMatch = /\?family=(ipv4|ipv6)$/.exec(proxyUrl);
  const base = familyMatch ? proxyUrl.slice(0, -familyMatch[0].length) : proxyUrl;
  const url = new URL(base);
  const hostname = bareHostname(url.hostname);
  const port = Number(explicitPortOf(base) ?? (url.port || defaultProxyPort(url.protocol)));
  const familyDirective = familyMatch ? (familyMatch[1] === "ipv6" ? 6 : 4) : null;
  const literal = net.isIP(hostname);
  const literalFamily = literal === 4 || literal === 6 ? literal : null;
  if (familyDirective && literalFamily && literalFamily !== familyDirective) {
    throw new Error("Proxy family directive contradicts its IP literal host");
  }
  return {
    protocol: url.protocol,
    hostname,
    port,
    username: decodeCredential(url.username),
    password: decodeCredential(url.password),
    family: familyDirective ?? literalFamily,
    familyDirective,
    cleanOrigin: `${url.protocol}//${formatAddressForUrl(hostname)}:${port}`,
  };
}

/** `Proxy-Authorization` for an HTTP(S) proxy with credentials, else no header. */
export function proxyAuthHeadersOf(proxy: ParsedActiveProxy): Record<string, string> {
  if (!proxy.username && !proxy.password) return {};
  const token = Buffer.from(`${proxy.username}:${proxy.password}`).toString("base64");
  return { "proxy-authorization": `Basic ${token}` };
}

// ── Error redaction ────────────────────────────────────────────────────────────────────────

/** Remove a proxy URL, its credentials and any `scheme://user:pass@` userinfo from a message. */
export function redactProxySecrets(message: string, proxyUrl?: string | null): string {
  let out = String(message ?? "");
  if (proxyUrl) {
    const secrets = new Set<string>([proxyUrl, proxyUrl.replace(/\?family=(ipv4|ipv6)$/, "")]);
    try {
      const parsed = new URL(proxyUrl.replace(/\?family=(ipv4|ipv6)$/, ""));
      for (const part of [parsed.username, parsed.password]) {
        if (!part) continue;
        secrets.add(part);
        try {
          secrets.add(decodeURIComponent(part));
        } catch {
          // Undecodable credential: the raw form is already listed.
        }
      }
    } catch {
      // Unparseable proxy URL: only the literal string is redacted.
    }
    for (const secret of [...secrets].sort((a, b) => b.length - a.length)) {
      if (secret.length >= 3) out = out.split(secret).join("[redacted]");
    }
  }
  return out.replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, "$1[redacted]@");
}

function codeOf(value: unknown): unknown {
  return value && typeof value === "object" ? (value as { code?: unknown }).code : undefined;
}

/** `error.code`, else the code of its `cause` (undici wraps socket errors one level deep). */
function errorCodeOf(error: unknown): unknown {
  const cause = error && typeof error === "object" ? (error as { cause?: unknown }).cause : null;
  return codeOf(error) ?? codeOf(cause);
}

/** Copy of `error` safe to surface: redacted message (incl. the cause), allow-listed `code`. */
export function sanitizeProxyError(error: unknown, proxyUrl?: string | null): Error {
  const source = error && typeof error === "object" ? (error as Record<string, unknown>) : {};
  const cause = source.cause && typeof source.cause === "object" ? source.cause : null;
  const baseMessage = error instanceof Error ? error.message : String(error);
  const causeMessage = cause instanceof Error ? cause.message : "";
  const message =
    causeMessage && !baseMessage.includes(causeMessage)
      ? `${baseMessage}: ${causeMessage}`
      : baseMessage;
  const sanitized = new Error(redactProxySecrets(message, proxyUrl)) as Error & { code?: string };
  const code = errorCodeOf(error);
  if (typeof code === "string" && /^[A-Z0-9_:-]{1,64}$/.test(code)) sanitized.code = code;
  if (error instanceof Error && error.name === "AbortError") sanitized.name = "AbortError";
  return sanitized;
}

/**
 * Failures of the hop TO the proxy. `UND_ERR_CONNECT_TIMEOUT` is what undici's `buildConnector`
 * raises when an HTTP(S) proxy never completes TCP/TLS. `UND_ERR_SOCKET` / `UND_ERR_INFO` (proxy
 * closed before answering CONNECT) must be re-coded too: undici's client treats a connector error
 * with either code as recoverable and re-runs connect() in a hot loop. `ETIMEDOUT` is deliberately
 * absent: the request deadline uses it and must stay a TIMEOUT.
 */
export const PROXY_UNREACHABLE_CODES: ReadonlySet<string> = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EPIPE",
  "PROXY_CONNECT_TIMEOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_INFO",
  "UND_ERR_SOCKET",
]);

/**
 * `socks` rejects a failed handshake WITH THE PROXY (closed during the greeting, auth refused, no
 * acceptable auth method, malformed greeting/final reply) with an uncoded `SocksClientError` whose
 * message is one of its `ERRORS` constants (node_modules/socks/build/common/constants.js). A real
 * destination rejection ("Socks5 proxy rejected connection - <RFC 1928 reply>") is handled below:
 * it must stay retryable so the next attempt can try the other address family. The pinned / DoH
 * tunnels validate the wire themselves (`socks5WireHandshake.ts`) and code proxy failures
 * PROXY_UNREACHABLE directly; their destination rejections use the same RFC 1928 names.
 */
const SOCKS_PROXY_ESTABLISHMENT_MESSAGES: ReadonlySet<string> = new Set([
  "Socket closed",
  "Negotiation error",
  "Socks5 Authentication failed",
  "SocksClient internal error (this should not happen)",
  "Received invalid Socks5 initial handshake response",
  "Received invalid Socks5 initial handshake (invalid socks version)",
  "Received invalid Socks5 initial handshake (no accepted authentication type)",
  "Received invalid Socks5 initial handshake (unknown authentication type)",
  "Received invalid Socks5 final handshake response",
]);

const SOCKS5_REJECTED_PREFIX = "Socks5 proxy rejected connection - ";

/** The non-zero RFC 1928 REP names of `socks`' `Socks5Response`: real destination rejections. */
const SOCKS5_DESTINATION_REJECTIONS: ReadonlySet<string> = new Set([
  "Failure",
  "NotAllowed",
  "NetworkUnreachable",
  "HostUnreachable",
  "ConnectionRefused",
  "TTLExpired",
  "CommandNotSupported",
  "AddressNotSupported",
]);

/**
 * An uncoded SOCKS5 proxy-hop establishment failure (never an abort or a timeout). `socks` also
 * reports a malformed final reply as a rejection: a bad version with REP=0 reads "... - Granted"
 * and an out-of-spec REP "... - undefined". Only the RFC 1928 rejection names are destination
 * replies; any other suffix is the proxy failing the protocol.
 */
export function isSocksProxyEstablishmentError(error: unknown): boolean {
  if (!(error instanceof Error) || error.name === "AbortError") return false;
  if (errorCodeOf(error) !== undefined) return false;
  if (SOCKS_PROXY_ESTABLISHMENT_MESSAGES.has(error.message)) return true;
  if (!error.message.startsWith(SOCKS5_REJECTED_PREFIX)) return false;
  return !SOCKS5_DESTINATION_REJECTIONS.has(error.message.slice(SOCKS5_REJECTED_PREFIX.length));
}

/** Re-code a proxy-hop failure (own or `cause` code) as non-retryable `PROXY_UNREACHABLE`. */
export function tagProxyUnreachable<T>(error: T): T {
  const code = errorCodeOf(error);
  if (
    (typeof code === "string" && PROXY_UNREACHABLE_CODES.has(code)) ||
    isSocksProxyEstablishmentError(error)
  ) {
    (error as { code?: string }).code = "PROXY_UNREACHABLE";
  }
  return error;
}

/**
 * A failure of the hop TO the proxy, re-coded so undici's Agent never re-dials a bad or closing
 * proxy. A proxy cert SAN mismatch is re-coded too: undici's client re-dials on
 * ERR_TLS_CERT_ALTNAME_INVALID whenever the destination servername differs from the proxy's.
 * Destination TLS errors never come through here.
 */
export function mapProxyHopError(cause: Error, proxyUrl: string): Error {
  const error: Error & { code?: string } = sanitizeProxyError(tagProxyUnreachable(cause), proxyUrl);
  if (error.code === "ERR_TLS_CERT_ALTNAME_INVALID") error.code = "PROXY_UNREACHABLE";
  return error;
}

// ── Cancellation primitives ────────────────────────────────────────────────────────────────

// The socket teardown primitives live in the leaf `socketResetTracker.ts` (shared with the
// direct dispatchers); re-exported here so every import path keeps working.
export {
  abortError,
  closeTunnelWith,
  createPendingResetTracker,
  createTrackedConnector,
  dropSocket,
  isSocketPendingReset,
  resetSocket,
  resetSocketSoon,
  SINGLE_USE_OPTIONS,
  trackUntilClose,
  watchSignals,
  type ConnectorCallback,
  type ConnectorOptions,
  type PendingResetTracker,
  type ScheduleReset,
  type TrackedConnector,
} from "@/shared/network/socketResetTracker";

export function destinationPort(options: ConnectorOptions): number {
  return options.port ? Number(options.port) : options.protocol === "https:" ? 443 : 80;
}

export function tunnelTimeoutError(message: string): Error {
  return Object.assign(new Error(message), { code: "ETIMEDOUT" });
}

/** The proxy's own handshake cap (not the request deadline) ran out: a PROXY_UNREACHABLE. */
export function proxyConnectTimeoutError(message: string): Error {
  return Object.assign(new Error(message), { code: "PROXY_CONNECT_TIMEOUT" });
}

/**
 * `buildConnector` for the hop to a proxy (`family` pins it like `?family=`). For an HTTPS proxy
 * the TCP connection is opened first and TLS starts once it is up, so a stalled TLS handshake can
 * still be reset (`buildTcpFirstTlsConnector`); `resetTracker` tracks an overdue connect's reset.
 */
export function buildProxyHopConnector(
  family: 4 | 6 | null,
  resetTracker?: PendingResetTracker
): buildConnector.connector {
  return buildTcpFirstTlsConnector({ family, resetTracker });
}

// ── Single-use proxy tunnels ───────────────────────────────────────────────────────────────

/** Settles a tunnel exactly once: `(null, tunnel)` or `(error, null)`. */
export type TunnelCallback = (error: Error | null, tunnel: net.Socket | null) => void;

export interface ConnectTunnelHop {
  /**
   * CONNECT to `authority` on a fresh single-use proxy `Client`; `onSettled` gets the tunnel on
   * HTTP 200, else the raw error (`PROXY_CONNECT_REFUSED` names `refusedTarget`) or the cancel
   * cause. Returns the cancel for this CONNECT, a no-op once it has settled.
   */
  open: (
    authority: string,
    refusedTarget: string,
    onSettled: TunnelCallback
  ) => (cause: Error) => void;
  /** Cancellation: reset every hop (even handed out) and tunnel, destroy clients; opens fail. */
  cancelAll: (cause: Error) => void;
  /** Normal completion, once the dispatcher on top has closed: owed resets, then close clients. */
  close: () => Promise<void>;
  /**
   * `resetSocketSoon` for a cancelled `tunnel` from `open`: its client is destroyed only after
   * the reset ran, and no graceful close (tunnel 'close', `close()`) gets there first.
   */
  resetTunnelSoon: ScheduleReset;
}

/**
 * The CONNECT hop to an HTTP(S) proxy, shared by the pinned dispatcher and DoH.
 *
 *  - Until CONNECT settles, the established hop socket stays tracked, so a cancel resets it (RST)
 *    BEFORE aborting the CONNECT and destroying the client: a FIN would queue behind CONNECT
 *    bytes a never-reading proxy left unread, and its connection would stay open.
 *  - On HTTP 200 the client is closed only once the tunnel closes: over an `h2` proxy the tunnel
 *    is a stream of the client's own session, which `close()` would tear down mid-use.
 *  - A deferred reset owns its client's teardown (`resetTunnelSoon`); `options.resetTracker`
 *    shares those pending resets with the dispatcher on top.
 */
export function createConnectTunnelHop(
  proxy: ParsedActiveProxy,
  options?: { resetTracker?: PendingResetTracker }
): ConnectTunnelHop {
  const namedHttpsProxy = proxy.protocol === "https:" && net.isIP(proxy.hostname) === 0;
  const resets = options?.resetTracker ?? createPendingResetTracker();
  const rawHopConnect = buildProxyHopConnector(proxy.family, resets);
  // The proxy hop's SNI is the proxy's own name — never the destination from the CONNECT `Host` —
  // and none for an IP-literal proxy (RFC 6066), whose certificate is still verified by IP SAN.
  const hopConnect: buildConnector.connector =
    proxy.protocol === "https:"
      ? (opts, cb) =>
          rawHopConnect({ ...opts, servername: namedHttpsProxy ? proxy.hostname : undefined }, cb)
      : rawHopConnect;
  const authHeaders = proxyAuthHeadersOf(proxy);
  const pending = new Set<(cause: Error) => void>();
  const clients = new Set<Client>();
  const tunnels = new Set<Duplex>();
  const tunnelToClient = new Map<Duplex, Client>();
  // Clients whose teardown a scheduled reset owns: never closed (FIN) or destroyed before it ran.
  const resetMarkedClients = new Set<Client>();
  // Every hop TCP socket until it closes: a cancel resets it even after the tunnel was handed out.
  const backingSockets = new Set<net.Socket>();
  let cancelReason: Error | null = null;

  const resetOwnedBy = (client: Client, ...args: Parameters<ScheduleReset>): Promise<void> => {
    resetMarkedClients.add(client);
    clients.delete(client);
    const reset = resets.schedule(...args);
    void resets.track(
      reset.finally(() => {
        resetMarkedClients.delete(client);
        return client.destroy().catch(() => {});
      })
    );
    return reset;
  };

  const resetTunnelSoon: ScheduleReset = (tunnel, reason, alsoDrop) => {
    const client = tunnel ? tunnelToClient.get(tunnel) : undefined;
    if (!tunnel || !client) return resets.schedule(tunnel, reason, alsoDrop);
    tunnels.delete(tunnel);
    tunnelToClient.delete(tunnel);
    return resetOwnedBy(client, tunnel, reason, alsoDrop);
  };

  const open: ConnectTunnelHop["open"] = (authority, refusedTarget, onSettled) => {
    if (cancelReason) {
      const reason = cancelReason;
      queueMicrotask(() => onSettled(reason, null));
      return () => {};
    }
    let settled = false;
    let hopSocket: net.Socket | null = null; // Established, CONNECT not answered yet.
    // Tracked: a proxy TCP/TLS handshake still in flight is not owned by `client` yet.
    const hopConnector = createTrackedConnector(hopConnect, { resetTracker: resets });
    const captureHop: buildConnector.connector = (opts, callback) =>
      hopConnector.connect(opts, (error, socket) => {
        if (error || !socket) return callback(error ?? abortError(), null);
        const backing = resolveBackingSocket(socket);
        if (backing instanceof net.Socket) trackUntilClose(backingSockets, backing);
        if (settled || cancelReason) {
          const cause = cancelReason ?? abortError();
          // Possibly inside the proxy TLS handshake callback.
          void resetOwnedBy(client, socket, cause);
          return callback(cause, null);
        }
        hopSocket = socket;
        socket.once("close", () => {
          if (hopSocket === socket) hopSocket = null;
        });
        callback(null, socket);
      });
    const client = new Client(proxy.cleanOrigin, { ...SINGLE_USE_OPTIONS, connect: captureHop });
    clients.add(client);
    const connectController = new AbortController();
    const settle = () => {
      settled = true;
      hopSocket = null;
      pending.delete(cancel);
    };
    const destroyClient = () => {
      if (resetMarkedClients.has(client)) return; // Destroyed once its reset has run.
      clients.delete(client);
      void client.destroy().catch(() => {});
    };
    const cancel = (cause: Error) => {
      if (settled) return;
      const hop = hopSocket;
      settle();
      // The client is destroyed only once the hop's (deferred) reset has run.
      if (hop) void resetOwnedBy(client, hop, cause);
      hopConnector.cancelAll(cause);
      connectController.abort();
      destroyClient();
      onSettled(cause, null);
    };
    pending.add(cancel);
    client
      .connect({
        origin: proxy.cleanOrigin,
        port: proxy.port,
        path: authority,
        signal: connectController.signal,
        headers: { ...authHeaders, host: authority },
        ...(namedHttpsProxy ? { servername: proxy.hostname } : {}),
      } as never)
      .then(
        ({ socket: duplex, statusCode }) => {
          const tunnel = duplex as net.Socket;
          const establishedHop = hopSocket; // `settle()` forgets it.
          if (settled || cancelReason) {
            const cause = cancelReason ?? abortError();
            const owed = !settled;
            if (owed) settle();
            void resetOwnedBy(client, establishedHop ?? tunnel, cause, tunnel);
            if (owed) onSettled(cause, null);
            return;
          }
          settle();
          if (statusCode !== 200) {
            dropSocket(tunnel);
            destroyClient();
            const refused = new Error(
              `Proxy refused CONNECT to the ${refusedTarget} (HTTP ${statusCode})`
            );
            return onSettled(Object.assign(refused, { code: "PROXY_CONNECT_REFUSED" }), null);
          }
          // Over an `h2` proxy the tunnel is a stream of the hop's session: link it to the TCP
          // socket under that session so a cancel (`resetSocketSoon`) still resets the hop. A
          // normal close never consults the link.
          if (establishedHop && establishedHop !== tunnel) {
            const backing = resolveBackingSocket(establishedHop);
            if (backing !== tunnel && backing instanceof net.Socket) {
              linkBackingSocket(tunnel, backing);
            }
          }
          tunnels.add(tunnel);
          tunnelToClient.set(tunnel, client);
          let clientClosed = false;
          const closeClientOnce = () => {
            if (clientClosed) return;
            clientClosed = true;
            tunnels.delete(tunnel);
            // One turn later: a destination TLS error destroys the tunnel BEFORE its callback can
            // notice a cancel (deadline passed) and claim this client for the reset.
            setImmediate(() => {
              tunnelToClient.delete(tunnel);
              // A scheduled reset or `cancelAll` owns this client's teardown.
              if (resetMarkedClients.has(client) || cancelReason !== null) return;
              clients.delete(client);
              // Reset already requested (e.g. synchronously): never FIN the hop behind it.
              if (isSocketPendingReset(tunnel)) void client.destroy().catch(() => {});
              else void client.close().catch(() => {});
            });
          };
          if (tunnel.destroyed || (tunnel as { closed?: boolean }).closed) closeClientOnce();
          else tunnel.once("close", closeClientOnce);
          onSettled(null, tunnel);
        },
        (error: Error) => {
          if (settled) return destroyClient();
          settle();
          destroyClient();
          onSettled(error, null);
        }
      );
    return cancel;
  };

  return {
    open,
    cancelAll: (cause) => {
      cancelReason ??= cause;
      for (const cancel of [...pending]) cancel(cause);
      // Hop TCP sockets first (RST), then the tunnels; the clients are destroyed only once those
      // deferred resets ran (each holds its sockets' destroy until then, so nothing FINs first).
      const owed = [...backingSockets, ...tunnels].map((socket) => resets.schedule(socket, cause));
      backingSockets.clear();
      const doomed = [...clients, ...resetMarkedClients];
      void resets.track(
        Promise.all(owed).then(async () => {
          await Promise.all(doomed.map((client) => client.destroy().catch(() => {})));
        })
      );
      tunnels.clear();
      tunnelToClient.clear();
      clients.clear();
      resetMarkedClients.clear();
    },
    close: async () => {
      // The dispatcher on top has closed, so a CONNECT still pending serves no request: reset it
      // rather than wait on a proxy that may never answer.
      for (const cancel of [...pending]) cancel(abortError("The proxy tunnel hop was closed"));
      // Owed resets run before any graceful close, which would FIN the hop under them.
      await resets.drain();
      const open = [...clients].filter((client) => !resetMarkedClients.has(client));
      await Promise.all(open.map((client) => client.close().catch(() => {})));
      await resets.drain();
    },
    resetTunnelSoon,
  };
}

export interface SocksTunnelOptions {
  proxy: ParsedActiveProxy;
  proxyUrl: string;
  /** Sent as is: an IP literal (ATYP 1/4) or a hostname the proxy resolves (ATYP 3). */
  destinationHost: string;
  destinationPort: number;
  /** Shared request deadline (epoch ms); without one only SOCKS_HANDSHAKE_TIMEOUT_MS bounds it. */
  deadline: number | undefined;
  signals: Array<AbortSignal | null | undefined>;
  /** Holds the proxy socket from before TCP connect until it closes. */
  activeSockets?: Set<net.Socket>;
  /** Tracks the deferred reset of a failed / cancelled tunnel for the dispatcher on top. */
  resetTracker?: PendingResetTracker;
}

const SOCKS_TIMEOUT_MESSAGE = "SOCKS5 proxy handshake timed out";

/**
 * A SOCKS5 tunnel through the proxy, shared by the pinned dispatcher and DoH. One cap,
 * SOCKS_HANDSHAKE_TIMEOUT_MS, bounds TCP connect and the SOCKS5 handshake together and is armed
 * before TCP starts, so a stalled SYN or proxy-name lookup fails fast too. Errors, in order:
 * caller / lifecycle abort (AbortError), the request deadline (TIMEOUT), the SOCKS cap
 * (PROXY_UNREACHABLE), then the error itself, tagged when it is a proxy-hop failure. They are
 * re-checked whenever I/O completes a step (TCP connect, the final SOCKS5 reply): after an
 * event-loop stall that I/O can run before the overdue timer. The handshake itself is the strict
 * RFC 1928 / RFC 1929 one of `performSocks5ConnectHandshake`.
 * `callback` runs once; the returned function cancels with `reason`.
 */
export function openSocksTunnel(
  options: SocksTunnelOptions,
  callback: TunnelCallback
): (reason: Error) => void {
  const { proxy, deadline, signals } = options;
  const scheduleReset = options.resetTracker?.schedule ?? resetSocketSoon;
  const budget = () => (deadline !== undefined ? deadline - Date.now() : Infinity);
  const cancelled = (): Error | null => {
    if (signals.some((signal) => signal?.aborted)) return abortError();
    if (deadline !== undefined && deadline - Date.now() <= 0) {
      return tunnelTimeoutError(SOCKS_TIMEOUT_MESSAGE);
    }
    return null;
  };
  // When the SOCKS cap (not the request deadline) bounds the handshake, its expiry means the
  // proxy is unresponsive: PROXY_UNREACHABLE, not a retryable or TIMEOUT failure.
  const capTimeoutError = (cappedBySocks: boolean) =>
    cappedBySocks
      ? proxyConnectTimeoutError(SOCKS_TIMEOUT_MESSAGE)
      : tunnelTimeoutError(SOCKS_TIMEOUT_MESSAGE);
  const report = (error: Error) =>
    callback(sanitizeProxyError(tagProxyUnreachable(error), options.proxyUrl), null);
  const preCancel = cancelled();
  if (preCancel) {
    queueMicrotask(() => report(preCancel));
    return () => {};
  }
  const socksCap = resolveSocksHandshakeTimeoutMs();
  const socksDeadline = Date.now() + socksCap;
  const initialBudget = budget();
  const cappedBySocks = socksCap < initialBudget;
  const expiredOrCancelled = (): Error | null => {
    const cancel = cancelled();
    if (cancel) return cancel;
    if (socksDeadline - Date.now() <= 0) return capTimeoutError(true);
    return null;
  };

  let done = false;
  let detachHandshake: (() => void) | null = null;
  const timer = setTimeout(
    () => fail(expiredOrCancelled() ?? capTimeoutError(cappedBySocks)),
    Math.max(1, Math.min(initialBudget, socksCap))
  );
  const unwatch = watchSignals(signals, () => fail(abortError()));
  const socket = net.connect({
    host: proxy.hostname,
    port: proxy.port,
    ...(buildSocksFamilySocketOptions(proxy.family) as { family?: number }),
  });
  if (options.activeSockets) trackUntilClose(options.activeSockets, socket);
  const onSocketError = (error: Error) => fail(expiredOrCancelled() ?? error);
  const onEarlyClose = () => {
    const closed = new Error("SOCKS5 proxy closed before connecting");
    fail(expiredOrCancelled() ?? Object.assign(closed, { code: "ECONNRESET" }));
  };
  function settle() {
    done = true;
    clearTimeout(timer);
    unwatch();
    detachHandshake?.();
    socket.removeListener("error", onSocketError);
    socket.removeListener("close", onEarlyClose);
  }
  function fail(error: Error) {
    if (done) return;
    settle();
    void scheduleReset(socket, error);
    report(error);
  }
  socket.once("error", onSocketError);
  socket.once("close", onEarlyClose);
  socket.once("connect", () => {
    if (done) return;
    socket.removeListener("close", onEarlyClose); // The handshake reports a close from here on.
    const late = expiredOrCancelled();
    if (late) return fail(late);
    detachHandshake = performSocks5ConnectHandshake(
      socket,
      {
        destinationHost: options.destinationHost,
        destinationPort: options.destinationPort,
        username: proxy.username,
        password: proxy.password,
      },
      (error) => {
        if (done) return;
        const lateCancel = expiredOrCancelled();
        if (lateCancel || error) return fail(lateCancel ?? (error as Error));
        settle();
        callback(null, socket);
      }
    );
  });
  return (reason) => fail(reason);
}

// ── Pinned destination choice ──────────────────────────────────────────────────────────────

/**
 * Pick the validated destination address for `attempt`. Every answer stays a candidate:
 * `?family=` only pins the hop to the proxy, not the proxy's own egress, so families are
 * interleaved starting with `family` (else the first answer's) and attempt 2 always tries the
 * other family when there is one.
 */
export function selectPinnedAddress(
  addresses: DnsLookupResult[],
  family: 4 | 6 | null,
  attempt: number
): string {
  const leadFamily = family ?? addresses[0]?.family ?? null;
  const primary = leadFamily ? addresses.filter((entry) => entry.family === leadFamily) : [];
  const secondary = leadFamily
    ? addresses.filter((entry) => entry.family !== leadFamily)
    : addresses;
  const pool: DnsLookupResult[] = [];
  for (let i = 0; i < Math.max(primary.length, secondary.length); i++) {
    if (i < primary.length) pool.push(primary[i]);
    if (i < secondary.length) pool.push(secondary[i]);
  }
  return pool[(Math.max(1, attempt) - 1) % pool.length].address;
}
