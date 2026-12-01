import net, { type LookupFunction } from "node:net";
import tls from "node:tls";
import type { Duplex } from "node:stream";
import { buildConnector, errors } from "undici";

/**
 * Socket teardown primitives shared by the direct pinned dispatchers (`dnsPinnedFetch.ts`), the
 * public-only proxy tunnels (`safeOutboundProxyHelpers.ts`, which re-exports them) and DoH:
 * cancellation signals, abortive resets that never run while a TLS callback is on the stack, the
 * destroy holds that keep a FIN from getting ahead of such a reset, and the tracked connector
 * that owns in-flight sockets. A leaf module: it imports nothing from this directory.
 */

// ── Cancellation primitives ────────────────────────────────────────────────────────────────

export const SINGLE_USE_OPTIONS = { keepAliveTimeout: 1, keepAliveMaxTimeout: 1, pipelining: 0 };

export type ConnectorOptions = {
  hostname: string;
  protocol: string;
  port: string;
  servername?: string;
  httpSocket?: unknown;
};
export type ConnectorCallback = Parameters<buildConnector.connector>[1];

export function abortError(message = "The pinned proxy connection was aborted"): Error {
  const error = new Error(message);
  error.name = "AbortError";
  return error;
}

/** Call `onAbort` once when any of the signals aborts; returns the unsubscribe function. */
export function watchSignals(
  signals: Array<AbortSignal | null | undefined>,
  onAbort: () => void
): () => void {
  const active = signals.filter((signal): signal is AbortSignal => !!signal);
  if (active.some((signal) => signal.aborted)) {
    queueMicrotask(onAbort);
    return () => {};
  }
  for (const signal of active) signal.addEventListener("abort", onAbort, { once: true });
  return () => {
    for (const signal of active) signal.removeEventListener("abort", onAbort);
  };
}

const swallow = () => {};

/**
 * One no-op 'error' listener, re-added after a `removeAllListeners("error")` (undici's CONNECT
 * upgrade does that to the tunnel): a late error on a socket we tear down is never uncaught.
 */
export function guardSocketErrors(socket: Duplex | null | undefined): void {
  if (socket && !socket.listeners("error").includes(swallow)) socket.on("error", swallow);
}

/**
 * Destroy a socket we no longer hand out; a late 'error' on it must not go unhandled. With a
 * `reason`, an in-flight `buildConnector` socket emits 'error', so undici clears its own connect
 * timer at once instead of holding a reference to it until the ~10s timeout.
 */
export function dropSocket(socket: Duplex | null | undefined, reason?: Error): void {
  if (!socket) return;
  guardSocketErrors(socket); // Also when destroyed: a nextTick error may still be on its way.
  if (socket.destroyed) return;
  if (reason) socket.destroy(reason);
  else socket.destroy();
}

// ── Backing sockets ────────────────────────────────────────────────────────────────────────

/**
 * The TCP socket under a TLS socket from `buildTcpFirstTlsConnector` (and back), and the one
 * under an upgraded `h2` CONNECT stream. Only resets and destroy holds consult them: `dropSocket`
 * and `closeTunnelWith` never do, so a normal close never resets the TCP connection.
 */
const tcpUnderTls = new WeakMap<Duplex, net.Socket>();
const tlsOverTcp = new WeakMap<Duplex, net.Socket>();

/** Link `upper` to the TCP socket under it; `twoWay` (a TLS socket over `tcp`) links back too. */
export function linkBackingSocket(upper: Duplex, tcp: net.Socket, twoWay = false): void {
  tcpUnderTls.set(upper, tcp);
  if (twoWay && upper instanceof net.Socket) tlsOverTcp.set(tcp, upper);
}

/** The socket at the bottom of `tcpUnderTls` links from `socket` (itself when there is none). */
export function resolveBackingSocket(socket: Duplex): Duplex {
  let current = socket;
  for (let depth = 0; depth < 8; depth++) {
    const under = tcpUnderTls.get(current);
    if (!under || under === current) break;
    current = under;
  }
  return current;
}

/** Sockets a reset was requested for (possibly still deferred): a graceful close must not win. */
const resetRequestedSockets = new WeakSet<Duplex>();

/** True once `socket` (or the TCP socket under it) is owned by a requested reset. */
export function isSocketPendingReset(socket: Duplex | null | undefined): boolean {
  if (!socket) return false;
  return (
    resetRequestedSockets.has(socket) || resetRequestedSockets.has(resolveBackingSocket(socket))
  );
}

// ── Destroy holds ──────────────────────────────────────────────────────────────────────────

type DestroyHold = {
  count: number;
  suppressed: { error?: Error } | null;
  original: Duplex["destroy"];
};
const destroyHolds = new WeakMap<Duplex, DestroyHold>();
/** Non-zero while a deferred reset tears its sockets down: no hold applies to it. */
let bypassDestroyHolds = 0;

/**
 * Hold `socket.destroy()` until the returned (idempotent) release has run; holds are counted.
 * A destroy meanwhile — `TLSWrap` closing its parent after a TLS failure, an Agent / Client
 * teardown, a response body cancel — is suppressed, so a reset owed to the socket still finds
 * it open. The last release replays a suppressed destroy unless a reset owns the socket.
 */
export function holdSocketDestroy(socket: Duplex | null | undefined): () => void {
  if (!socket || socket.destroyed) return () => {};
  let hold = destroyHolds.get(socket);
  if (!hold) {
    const state: DestroyHold = { count: 0, suppressed: null, original: socket.destroy };
    socket.destroy = function (this: Duplex, error?: Error) {
      if (state.count === 0 || bypassDestroyHolds > 0) return state.original.call(this, error);
      state.suppressed ??= { error };
      return this;
    } as Duplex["destroy"];
    destroyHolds.set(socket, state);
    hold = state;
  }
  const state = hold;
  state.count += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    state.count -= 1;
    const suppressed = state.suppressed;
    if (state.count > 0 || !suppressed) return;
    state.suppressed = null;
    if (socket.destroyed || resetRequestedSockets.has(socket)) return;
    guardSocketErrors(socket);
    state.original.call(socket, suppressed.error);
  };
}

/**
 * Hold the teardown of `tunnel` and the transport under it (the TCP socket, and a proxy TLS
 * socket over that) while a destination TLS handshake runs over it: Node destroys a failed TLS
 * socket's parent BEFORE the error reaches the connector callback, which may still need to reset
 * the transport (a cancel that landed meanwhile). Release once that callback has decided.
 */
export function holdTunnelTeardown(tunnel: Duplex): () => void {
  const backing = resolveBackingSocket(tunnel);
  const held = new Set<Duplex | undefined>([tunnel, backing, tlsOverTcp.get(backing)]);
  const releases = [...held].map(holdSocketDestroy).reverse();
  return () => {
    for (const release of releases) release();
  };
}

// ── Deferred resets ────────────────────────────────────────────────────────────────────────

/** The abortive close itself; only ever runs from `resetSocketSoon`'s `setImmediate`. */
function performSocketReset(
  socket: Duplex | null | undefined,
  reason: Error | undefined,
  alsoDrop: Duplex | null | undefined
): void {
  bypassDestroyHolds += 1;
  try {
    if (socket) {
      const tcp = resolveBackingSocket(socket);
      if (
        tcp instanceof net.Socket &&
        !tcp.destroyed &&
        !tcp.connecting &&
        !(tcp instanceof tls.TLSSocket) &&
        typeof tcp.resetAndDestroy === "function"
      ) {
        try {
          tcp.resetAndDestroy();
        } catch {
          // Not a TCP handle (e.g. a pipe): the plain destroy below closes it.
        }
      }
      dropSocket(tlsOverTcp.get(tcp), reason);
      if (tcp !== socket) dropSocket(tcp);
      dropSocket(socket, reason);
    }
    dropSocket(alsoDrop);
  } finally {
    bypassDestroyHolds -= 1;
  }
}

/**
 * Abortive close for a connection we cancel: an established TCP connection is reset (RST), not
 * closed with a FIN, so even a peer that never reads (a proxy stalling its TLS handshake, never
 * reading CONNECT, or no longer reading an upgraded `h2` tunnel) sees it at once; then the
 * sockets are dropped. A TLS socket or `h2` CONNECT stream is reset through the TCP socket under
 * it; a TCP socket still connecting is simply destroyed.
 *
 * The native reset only ever runs from `setImmediate`, once the current I/O callback has
 * returned: resetting the TCP handle under a TLS layer still inside its own callback (e.g. an
 * abort fired from 'secureConnect') crashes Node with SIGSEGV. It waits for the check phase of
 * the NEXT loop turn, so one I/O poll runs first: an in-process peer reads the handshake bytes
 * TLS just wrote (its Finished) before the RST, which an `http2` server otherwise never notices.
 * Until then every socket involved swallows errors, is pending reset (no graceful close FINs it)
 * and has its destroy held, so a synchronous teardown (TLS close, agent / client destroy, body
 * cancel) cannot FIN it first. `alsoDrop` is dropped after the reset. Settles once both ran.
 */
export function resetSocketSoon(
  socket: Duplex | null | undefined,
  reason?: Error,
  alsoDrop?: Duplex | null
): Promise<void> {
  if (!socket && !alsoDrop) return Promise.resolve();
  // A TCP socket not connected yet (`pending`), with no TLS over it, has nothing to reset and no
  // TLS callback on its stack: destroyed at once.
  if (
    socket instanceof net.Socket &&
    !(socket instanceof tls.TLSSocket) &&
    socket.pending &&
    !alsoDrop &&
    !tcpUnderTls.has(socket) &&
    !tlsOverTcp.has(socket)
  ) {
    resetRequestedSockets.add(socket);
    dropSocket(socket, reason);
    return Promise.resolve();
  }
  const backing = socket ? resolveBackingSocket(socket) : null;
  const alsoBacking = alsoDrop ? resolveBackingSocket(alsoDrop) : null;
  for (const owned of [socket, backing, alsoDrop, alsoBacking]) {
    if (!owned) continue;
    const over = tlsOverTcp.get(owned);
    guardSocketErrors(owned);
    guardSocketErrors(over);
    resetRequestedSockets.add(owned);
    if (over) resetRequestedSockets.add(over);
  }
  const held = new Set<Duplex | null | undefined>([socket, backing]);
  if (backing) held.add(tlsOverTcp.get(backing));
  const releases = [...held].map(holdSocketDestroy);
  return new Promise((resolve) => {
    const run = () => {
      try {
        for (const release of releases) release();
        performSocketReset(socket, reason, alsoDrop);
      } finally {
        resolve();
      }
    };
    setImmediate(() => setImmediate(run));
  });
}

/** `resetSocketSoon` without waiting for it: the native reset is never synchronous. */
export function resetSocket(socket: Duplex | null | undefined, reason?: Error): void {
  void resetSocketSoon(socket, reason);
}

export type ScheduleReset = typeof resetSocketSoon;

/** Deferred resets a dispatcher still owes: its graceful `close()` drains them first. */
export interface PendingResetTracker {
  /** `resetSocketSoon`, tracked until it has run. */
  schedule: ScheduleReset;
  /** Track a cleanup chained on a scheduled reset. */
  track: (promise: Promise<void>) => Promise<void>;
  /** Settles once nothing is pending, including resets queued while draining. */
  drain: () => Promise<void>;
}

export function createPendingResetTracker(): PendingResetTracker {
  const pending = new Set<Promise<void>>();
  const track = (promise: Promise<void>) => {
    const entry = promise.catch(() => {});
    pending.add(entry);
    void entry.finally(() => pending.delete(entry));
    return entry;
  };
  return {
    schedule: (socket, reason, alsoDrop) => track(resetSocketSoon(socket, reason, alsoDrop)),
    track,
    drain: async () => {
      while (pending.size > 0) await Promise.all([...pending]);
    },
  };
}

/** Track `socket` in `set` until it closes. */
export function trackUntilClose(set: Set<net.Socket>, socket: net.Socket): void {
  set.add(socket);
  socket.once("close", () => set.delete(socket));
}

/**
 * Close `tunnel` once the destination TLS socket over it closes. TLS does not close a tunnel that
 * is not a socket (an `h2` CONNECT stream), and the proxy client behind that stream only closes
 * after its tunnel has (see `createConnectTunnelHop`). A tunnel owed a reset is left to it.
 */
export function closeTunnelWith(tlsSocket: Duplex, tunnel: Duplex): void {
  const closeTunnel = () => {
    if (!isSocketPendingReset(tunnel)) dropSocket(tunnel);
  };
  if ((tlsSocket as { closed?: boolean }).closed) return closeTunnel();
  tlsSocket.once("close", closeTunnel);
}

// ── Connectors ─────────────────────────────────────────────────────────────────────────────

type SocketReturningConnector = (
  options: buildConnector.Options,
  callback: (error: Error | null, socket: net.Socket | null) => void
) => unknown;

const TCP_CONNECT_TIMEOUT_MS = 10_000; // undici's buildConnector default

export interface TcpFirstTlsConnectorOptions {
  /** Pin the address family (no Happy Eyeballs), like a proxy's `?family=`. */
  family?: 4 | 6 | null;
  /** Connect-time lookup (dual-stack, `options.all`), e.g. one serving only pinned addresses. */
  lookup?: LookupFunction;
  connectTimeoutMs?: number;
  /** Tracks the reset of a connect that lands overdue or cancelled. */
  resetTracker?: PendingResetTracker;
}

/**
 * `buildConnector` whose HTTPS connections open TCP first and start TLS once it is up, so the
 * TCP socket (returned at once, so `createTrackedConnector` tracks the whole handshake) can be
 * reset even while TLS stalls. The TCP phase keeps undici's connect timeout
 * (UND_ERR_CONNECT_TIMEOUT); a connect that lands overdue or cancelled never starts TLS. Plain
 * HTTP and TLS upgrades of an existing socket go straight to `buildConnector`.
 */
export function buildTcpFirstTlsConnector(
  options: TcpFirstTlsConnectorOptions = {}
): buildConnector.connector {
  const { family, lookup } = options;
  const timeoutMs = options.connectTimeoutMs ?? TCP_CONNECT_TIMEOUT_MS;
  const scheduleReset = options.resetTracker?.schedule ?? resetSocketSoon;
  const socketOptions = family
    ? { family, autoSelectFamily: false }
    : lookup
      ? { lookup, autoSelectFamily: true }
      : {};
  const raw = buildConnector(socketOptions as never) as SocketReturningConnector;
  const connect: SocketReturningConnector = (opts, callback) => {
    if (opts.protocol !== "https:" || opts.httpSocket) return raw(opts, callback);
    const hostname = String(opts.hostname);
    const host =
      hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
    const port = Number(opts.port) || 443;
    const tcp = net.connect({ host, port, ...socketOptions });
    const connectDeadline = Date.now() + timeoutMs;
    const timeoutError = () =>
      new errors.ConnectTimeoutError(
        `Connect Timeout Error (attempted address: ${opts.hostname}:${port})`
      );
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      tcp.destroy(timeoutError());
    }, timeoutMs).unref();
    const onError = (error: Error) => {
      clearTimeout(timer);
      callback(error, null);
    };
    tcp.once("error", onError);
    tcp.once("connect", () => {
      clearTimeout(timer);
      tcp.removeListener("error", onError);
      // Overdue (its timer not run yet after an event-loop stall) or cancelled: never start TLS.
      if (
        timedOut ||
        tcp.destroyed ||
        isSocketPendingReset(tcp) ||
        connectDeadline - Date.now() <= 0
      ) {
        void scheduleReset(tcp);
        return callback(timeoutError(), null);
      }
      // Errors now surface on the TLS socket; a late one on the TCP object must not go unhandled.
      tcp.on("error", () => {});
      tcp.setNoDelay(true).setKeepAlive(true, 60_000);
      const tlsSocket = raw({ ...opts, httpSocket: tcp }, callback);
      if (!(tlsSocket instanceof net.Socket)) return;
      linkBackingSocket(tlsSocket, tcp, true);
      // A TCP socket owed a (deferred) reset must not be FIN-closed first.
      tlsSocket.once("close", () => {
        if (!isSocketPendingReset(tcp)) dropSocket(tcp);
      });
    });
    return tcp;
  };
  return connect as buildConnector.connector;
}

export interface TrackedConnector {
  connect: buildConnector.connector;
  /** Reset every in-flight socket and fail its connect once (later connects fail too). */
  cancelAll: (reason?: Error) => void;
  /** Unsubscribe from `options.signal`. */
  dispose: () => void;
}

type ConnectEntry = { socket: net.Socket | null; settled: boolean; callback: ConnectorCallback };

/**
 * Wrap a connector so its in-flight sockets can be cancelled. undici's `buildConnector` returns
 * the TCP/TLS socket synchronously, but neither a `Client` nor an `Agent` owns it until the
 * callback settles: destroying them leaves a stalled handshake open until undici's own ~10s
 * connect timeout. Cancelling schedules a reset of every tracked socket and fails its callback
 * exactly once with an AbortError / ETIMEDOUT — never UND_ERR_SOCKET / UND_ERR_INFO, which
 * undici re-dials.
 */
export function createTrackedConnector(
  innerConnect: buildConnector.connector,
  options?: { signal?: AbortSignal | null; resetTracker?: PendingResetTracker }
): TrackedConnector {
  const scheduleReset = options?.resetTracker?.schedule ?? resetSocketSoon;
  const inFlight = new Set<ConnectEntry>();
  let cancelReason: Error | null = options?.signal?.aborted ? abortError() : null;
  const settle = (entry: ConnectEntry): boolean => {
    if (entry.settled) return false;
    entry.settled = true;
    inFlight.delete(entry);
    return true;
  };

  const connect: buildConnector.connector = (connectOpts, callback) => {
    const reason = cancelReason;
    if (reason) {
      queueMicrotask(() => callback(reason, null));
      return;
    }
    const entry: ConnectEntry = { socket: null, settled: false, callback };
    inFlight.add(entry);
    let returned: unknown;
    try {
      returned = (innerConnect as SocketReturningConnector)(connectOpts, (error, socket) => {
        // Cancelled first: a socket that still surfaces here is nobody's, so it is dropped.
        if (!settle(entry)) return dropSocket(socket);
        // Cancelled meanwhile (e.g. inside a TLS handshake callback): never handed out.
        const late = cancelReason ?? (options?.signal?.aborted ? abortError() : null);
        if (late) {
          void scheduleReset(socket, late);
          return callback(late, null);
        }
        if (error) callback(error, null);
        else if (socket) callback(null, socket);
      });
    } catch (error) {
      settle(entry);
      throw error;
    }
    if (!(returned instanceof net.Socket) || entry.settled) return;
    entry.socket = returned;
    returned.once("close", () => {
      if (!settle(entry)) return;
      const closed = new Error("Proxy connection closed before it was established");
      callback(Object.assign(closed, { code: "ECONNRESET" }), null);
    });
  };

  const cancelAll = (reason?: Error) => {
    const cause = reason ?? abortError();
    cancelReason ??= cause;
    for (const entry of [...inFlight]) {
      if (!settle(entry)) continue;
      void scheduleReset(entry.socket, cause);
      entry.callback(cause, null);
    }
  };

  const signal = options?.signal;
  const onAbort = () => cancelAll(abortError());
  if (signal && !signal.aborted) signal.addEventListener("abort", onAbort, { once: true });
  return {
    connect,
    cancelAll,
    dispose: () => signal?.removeEventListener("abort", onAbort),
  };
}
