import net from "node:net";
import { Agent, buildConnector } from "undici";
import { proxyConfigToUrl } from "@omniroute/open-sse/utils/proxyDispatcher.ts";
import { assertHostnameSupportsFamilyBounded } from "@omniroute/open-sse/utils/proxyFamilyResolve.ts";
import type { EffectiveOutboundRoute } from "@omniroute/open-sse/utils/proxyRoute.ts";
import {
  bareHostname,
  formatAddressForUrl,
  LookupAbortedError,
  LookupTimedOutError,
  type DnsLookupResult,
  type PinnedDispatcher,
} from "@/shared/network/dnsPinnedFetch";
import { parseAndValidatePublicUrl } from "@/shared/network/outboundUrlGuard";
import {
  abortError,
  closeTunnelWith,
  createConnectTunnelHop,
  createPendingResetTracker,
  createTrackedConnector,
  defaultProxyPort,
  destinationPort,
  dropSocket,
  explicitPortOf,
  isSocketPendingReset,
  mapProxyHopError,
  openSocksTunnel,
  sanitizeProxyError,
  selectPinnedAddress,
  SINGLE_USE_OPTIONS,
  tunnelTimeoutError,
  watchSignals,
  type ConnectorCallback,
  type ConnectorOptions,
  type ParsedActiveProxy,
  type ScheduleReset,
  type TrackedConnector,
} from "@/shared/network/safeOutboundProxyHelpers";
import { holdTunnelTeardown } from "@/shared/network/socketResetTracker";

export {
  createTrackedConnector,
  isSocksProxyEstablishmentError,
  parseActiveProxyUrl,
  PROXY_UNREACHABLE_CODES,
  redactProxySecrets,
  sanitizeProxyError,
  selectPinnedAddress,
  tagProxyUnreachable,
  type ParsedActiveProxy,
  type TrackedConnector,
} from "@/shared/network/safeOutboundProxyHelpers";
export {
  createPerCallDohDispatcher,
  createProxiedDohLookup,
  DnsWireError,
  encodeDnsQuery,
  parseDnsResponse,
} from "@/shared/network/safeOutboundProxyDoh";

/**
 * `public-only` on a proxied route (#7430 follow-up). The proxy, not this process, resolves the
 * destination name, so a local lookup proves nothing about where the request lands — and it
 * leaks the destination to the local resolver. A proxied hostname is therefore only allowed when
 *
 *  1. the operator lists the exact proxy/relay in OMNIROUTE_TRUSTED_PUBLIC_EGRESS_PROXIES
 *     (it enforces public-only egress itself), or
 *  2. the destination is resolved through the SAME proxy (RFC 8484 DoH at
 *     OMNIROUTE_PUBLIC_ONLY_REMOTE_DNS_URL, or the `remoteDnsLookup` seam), every answer is
 *     public, and the proxy is told to connect to the validated IP itself (SOCKS5 ATYP 1/4 or
 *     `CONNECT <ip>:<port>`) while TLS SNI, certificate checks and `Host` keep the hostname.
 *
 * Anything else fails closed. The proxy type alone never implies trust.
 */

export const TRUSTED_EGRESS_PROXIES_ENV = "OMNIROUTE_TRUSTED_PUBLIC_EGRESS_PROXIES";
export const PUBLIC_ONLY_REMOTE_DNS_URL_ENV = "OMNIROUTE_PUBLIC_ONLY_REMOTE_DNS_URL";

/** A policy violation; `safeOutboundFetch` reports it as URL_GUARD_BLOCKED. */
export class ProxyPolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProxyPolicyError";
  }
}

// ── Operator allowlist ─────────────────────────────────────────────────────────────────────

const ALLOWLIST_PROTOCOLS = new Set(["http:", "https:", "socks5:"]);

function normalizeHostnameForKey(hostname: string): string {
  return hostname.trim().toLowerCase().replace(/\.$/, "");
}

function normalizePathname(pathname: string): string {
  if (!pathname || pathname === "/") return "/";
  return pathname.replace(/\/+$/, "") || "/";
}

function canonicalKey(protocol: string, host: string, port: string, pathname: string): string {
  return `${protocol}//${host}:${port}${pathname}`;
}

/**
 * Parse the allowlist. Entries are exact proxy/relay URLs; malformed entries, wildcards, query
 * strings, fragments, credentials, unsupported schemes (incl. `socks5h:`) and paths on forward
 * proxies are ignored, so a typo can only ever trust less.
 */
export function parseTrustedEgressAllowlist(
  raw: string | undefined = process.env.OMNIROUTE_TRUSTED_PUBLIC_EGRESS_PROXIES
): Set<string> {
  const keys = new Set<string>();
  for (const entry of (raw ?? "").split(",")) {
    const value = entry.trim();
    if (!value || /[*?#@\s]/.test(value)) continue;
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      continue;
    }
    if (!ALLOWLIST_PROTOCOLS.has(url.protocol) || url.username || url.password) continue;
    if (url.search || url.hash) continue;
    const host = normalizeHostnameForKey(url.hostname);
    if (!host) continue;
    const pathname = normalizePathname(url.pathname);
    if (url.protocol !== "https:" && pathname !== "/") continue;
    const port = explicitPortOf(value) ?? (url.port || defaultProxyPort(url.protocol));
    keys.add(canonicalKey(url.protocol, host, port, pathname));
  }
  return keys;
}

/** Canonical key of the active proxy/relay route (credentials and `?family=` stripped). */
export function canonicalRouteKey(route: EffectiveOutboundRoute): string | null {
  if (route.kind === "direct" || !route.proxyUrl) return null;
  const raw = route.proxyUrl.replace(/\?family=(ipv4|ipv6)$/, "");
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (!ALLOWLIST_PROTOCOLS.has(url.protocol)) return null;
  const host = normalizeHostnameForKey(url.hostname);
  if (!host) return null;
  const port = explicitPortOf(raw) ?? (url.port || defaultProxyPort(url.protocol));
  const pathname = route.kind === "relay" ? normalizePathname(url.pathname) : "/";
  return canonicalKey(url.protocol, host, port, pathname);
}

/** True only when the operator listed this exact proxy/relay as a public-only egress. */
export function isTrustedPublicEgressRoute(route: EffectiveOutboundRoute): boolean {
  const key = canonicalRouteKey(route);
  return key !== null && parseTrustedEgressAllowlist().has(key);
}

// ── Remote DNS configuration ───────────────────────────────────────────────────────────────

/** The configured DoH endpoint, or null. A configured but unsafe URL throws (fail closed). */
export function resolveRemoteDnsUrl(
  raw: string | undefined = process.env.OMNIROUTE_PUBLIC_ONLY_REMOTE_DNS_URL
): URL | null {
  const value = raw?.trim();
  if (!value) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ProxyPolicyError(`${PUBLIC_ONLY_REMOTE_DNS_URL_ENV} is not a valid URL`);
  }
  if (url.protocol !== "https:") {
    throw new ProxyPolicyError(`${PUBLIC_ONLY_REMOTE_DNS_URL_ENV} must be an https: URL`);
  }
  if (url.username || url.password) {
    throw new ProxyPolicyError(`${PUBLIC_ONLY_REMOTE_DNS_URL_ENV} must not embed credentials`);
  }
  try {
    parseAndValidatePublicUrl(url);
  } catch {
    throw new ProxyPolicyError(
      `${PUBLIC_ONLY_REMOTE_DNS_URL_ENV} must point at a public resolver, not a private or local host`
    );
  }
  url.hash = "";
  return url;
}

// ── Active proxy family ────────────────────────────────────────────────────────────────────

/**
 * A configured proxy's normalized URL when it carries a `?family=` directive, else null. An
 * invalid config is null too: `runWithProxyContext` keeps reporting it as before.
 */
export function configuredFamilyProxyUrl(proxyConfig: unknown): string | null {
  try {
    const url = proxyConfigToUrl(proxyConfig);
    return url && /\?family=(ipv4|ipv6)$/.test(url) ? url : null;
  } catch {
    return null;
  }
}

/**
 * Fail closed when a `?family=` proxy host has no record in that family (proxy host only).
 * `timeoutMs` / `signal` bound the proxy-host lookup like `lookupWithDeadline`: an already
 * aborted signal or a spent budget throws before any lookup starts, and a late result of an
 * abandoned lookup is absorbed (never an unhandled rejection).
 */
export async function assertProxyFamilySupported(
  proxy: ParsedActiveProxy,
  options?: { timeoutMs?: number; signal?: AbortSignal | null }
): Promise<void> {
  const family = proxy.familyDirective;
  if (!family) return;
  const signal = options?.signal ?? null;
  try {
    await assertHostnameSupportsFamilyBounded(proxy.hostname, family, {
      timeoutMs: options?.timeoutMs,
      signal,
    });
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    if (code === "PROXY_FAMILY_ABORTED") {
      throw new LookupAbortedError(proxy.hostname, signal?.reason);
    }
    if (code === "PROXY_FAMILY_TIMEOUT") throw new LookupTimedOutError(proxy.hostname);
    throw error;
  }
}

// ── Pinned proxy dispatchers ───────────────────────────────────────────────────────────────

export interface PinnedProxyDispatcherOptions {
  proxy: ParsedActiveProxy;
  proxyUrl: string;
  originalHostname: string;
  addresses: DnsLookupResult[];
  attempt: number;
  deadline?: number;
  signal?: AbortSignal | null;
}

function hostnameMismatch(options: ConnectorOptions, expected: string): Error | null {
  if (bareHostname(String(options.hostname)).toLowerCase() === expected) return null;
  return new Error("Pinned proxy connect refused: unexpected destination host");
}

/**
 * The single cancellation gate for every tunnel entry and socket handoff (SOCKS5 and CONNECT,
 * plain and TLS). An abort wins over an elapsed deadline so it is never reported as a timeout;
 * re-checked at handoff because the I/O that completes a step can run after the deadline but
 * before the overdue timer callback does.
 */
function tunnelCancellationError(
  opts: PinnedProxyDispatcherOptions,
  lifecycle: AbortSignal,
  timeoutMessage: string
): Error | null {
  if (opts.signal?.aborted || lifecycle.aborted) return abortError();
  if (opts.deadline !== undefined && opts.deadline - Date.now() <= 0) {
    return tunnelTimeoutError(timeoutMessage);
  }
  return null;
}

/** Ref'd timer that fires once `opts.deadline` passes; none without a deadline. */
function deadlineTimer(opts: PinnedProxyDispatcherOptions, onTimeout: () => void) {
  if (opts.deadline === undefined) return undefined;
  return setTimeout(onTimeout, Math.max(0, opts.deadline - Date.now()));
}

/**
 * Hand a finished tunnel step's socket to undici — unless the shared gate says the request was
 * cancelled meanwhile, in which case the `tunnel` under `socket` (else `socket` itself) is reset,
 * so the proxy hop behind an upgraded `h2` tunnel sees an RST too, and `socket` is dropped. Both
 * happen once the TLS handshake callback this may run in has returned (`scheduleReset`, tracked
 * so the dispatcher's graceful close waits for it instead of FIN-closing the hop first).
 */
function handOffSocket(
  socket: net.Socket,
  opts: PinnedProxyDispatcherOptions,
  lifecycle: AbortSignal,
  timeoutMessage: string,
  callback: ConnectorCallback,
  scheduleReset: ScheduleReset,
  tunnel?: net.Socket
): void {
  const cancelled = tunnelCancellationError(opts, lifecycle, timeoutMessage);
  if (!cancelled) return callback(null, socket as never);
  void scheduleReset(tunnel ?? socket, cancelled, socket);
  callback(sanitizeProxyError(cancelled, opts.proxyUrl), null);
}

/**
 * Destination TLS over an open tunnel, still bounded by the request deadline and the caller and
 * dispatcher signals: undici's Agent does not own the socket until `callback` settles, so a
 * handshake that stalls would otherwise hold the tunnel open until undici's own connect timeout.
 * A cancel resets the tunnel and destroys the in-flight TLS socket (via `tlsConnector`) at once.
 * `callback` runs once; a destination TLS error (wrong name, untrusted CA) passes through as is
 * unless the request was cancelled (deadline / abort) by the time it lands: then it is cancelled.
 */
function handshakeOverTunnel(
  tlsConnector: TrackedConnector,
  options: ConnectorOptions,
  tunnel: net.Socket,
  opts: PinnedProxyDispatcherOptions,
  lifecycle: AbortSignal,
  callback: ConnectorCallback,
  scheduleReset: ScheduleReset
): void {
  const tlsTimeoutMessage = "Pinned proxy destination TLS handshake timed out";
  const entryCancel = tunnelCancellationError(opts, lifecycle, tlsTimeoutMessage);
  if (entryCancel) {
    void scheduleReset(tunnel, entryCancel);
    callback(sanitizeProxyError(entryCancel, opts.proxyUrl), null);
    return;
  }
  // A failed TLS handshake destroys the tunnel (and the proxy hop under it) BEFORE its error
  // reaches the callback below: held until that callback knows whether it is a cancellation.
  const releaseTunnelHold = holdTunnelTeardown(tunnel);
  let done = false;
  const cancel = (error: Error) => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    unwatch();
    // The reset takes its own hold before the tunnel's is released: no FIN in between.
    void scheduleReset(tunnel, error);
    releaseTunnelHold();
    tlsConnector.cancelAll(error);
    callback(sanitizeProxyError(error, opts.proxyUrl), null);
  };
  // Ref'd like the SOCKS5 handshake timer; every settle path below clears it.
  const timer = deadlineTimer(opts, () => cancel(tunnelTimeoutError(tlsTimeoutMessage)));
  const unwatch = watchSignals([opts.signal, lifecycle], () => cancel(abortError()));
  const { originalHostname } = opts;
  const onTls = (tlsErr: Error | null, tlsSocket: net.Socket | null) => {
    if (done) {
      dropSocket(tlsSocket);
      if (!isSocketPendingReset(tunnel)) dropSocket(tunnel);
      return;
    }
    done = true;
    clearTimeout(timer);
    unwatch();
    // A TLS error landing past the deadline (before the overdue timer ran) or after an abort is
    // that cancellation: reset the hop once this TLS callback has returned.
    const lateCancel = tunnelCancellationError(opts, lifecycle, tlsTimeoutMessage);
    if (lateCancel) {
      void scheduleReset(tunnel, lateCancel, tlsSocket);
      releaseTunnelHold();
      callback(sanitizeProxyError(lateCancel, opts.proxyUrl), null);
      return;
    }
    if (tlsErr !== null) {
      // On time: a graceful close (FIN), never a reset; the error passes through as is.
      releaseTunnelHold();
      dropSocket(tlsSocket);
      dropSocket(tunnel);
      callback(tlsErr, null);
      return;
    }
    closeTunnelWith(tlsSocket as net.Socket, tunnel);
    // A cancel found at handoff schedules its reset (and hold) before this one is released.
    handOffSocket(
      tlsSocket as net.Socket,
      opts,
      lifecycle,
      tlsTimeoutMessage,
      callback,
      scheduleReset,
      tunnel
    );
    releaseTunnelHold();
  };
  try {
    tlsConnector.connect(
      { ...options, hostname: originalHostname, servername: originalHostname, httpSocket: tunnel },
      onTls as ConnectorCallback
    );
  } catch (error) {
    releaseTunnelHold();
    throw error;
  }
}

function createPinnedSocksDispatcher(
  opts: PinnedProxyDispatcherOptions,
  pinnedAddress: string
): PinnedDispatcher {
  const { proxy, originalHostname } = opts;
  const lifecycle = new AbortController();
  const resets = createPendingResetTracker();
  // Proxy sockets until they close, also once handed to the agent: `destroy()` resets them.
  const activeSockets = new Set<net.Socket>();
  const tlsConnector = createTrackedConnector(buildConnector({}), { resetTracker: resets });
  const socksTimeoutMessage = "SOCKS5 proxy handshake timed out";

  const connect = (rawOptions: unknown, callback: ConnectorCallback) => {
    const options = rawOptions as ConnectorOptions;
    const mismatch = hostnameMismatch(options, originalHostname);
    if (mismatch) return callback(mismatch, null);
    const entryCancel = tunnelCancellationError(opts, lifecycle.signal, socksTimeoutMessage);
    if (entryCancel) return callback(sanitizeProxyError(entryCancel, opts.proxyUrl), null);
    openSocksTunnel(
      {
        proxy,
        proxyUrl: opts.proxyUrl,
        destinationHost: bareHostname(pinnedAddress),
        destinationPort: destinationPort(options),
        deadline: opts.deadline,
        signals: [opts.signal, lifecycle.signal],
        activeSockets,
        resetTracker: resets,
      },
      (error, tunnel) => {
        if (error || !tunnel) return callback(error ?? abortError(), null);
        // The SOCKS5 phase is over; handshakeOverTunnel re-arms the deadline and signals.
        if (options.protocol !== "https:") {
          return handOffSocket(
            tunnel.setNoDelay(),
            opts,
            lifecycle.signal,
            socksTimeoutMessage,
            callback,
            resets.schedule
          );
        }
        handshakeOverTunnel(
          tlsConnector,
          options,
          tunnel,
          opts,
          lifecycle.signal,
          callback,
          resets.schedule
        );
      }
    );
  };

  const agent = new Agent({ ...SINGLE_USE_OPTIONS, connect: connect as never });
  return {
    dispatcher: agent,
    // Non-destructive (never resets `activeSockets`), but waits for owed resets to run.
    close: async () => {
      try {
        await agent.close();
      } finally {
        await resets.drain();
        tlsConnector.dispose();
      }
    },
    destroy: async () => {
      // A handed-out tunnel a frozen proxy no longer reads only closes on an RST; scheduled
      // first, so the lifecycle abort below cannot FIN one before its reset.
      for (const socket of [...activeSockets]) void resets.schedule(socket, abortError());
      activeSockets.clear();
      lifecycle.abort();
      tlsConnector.cancelAll(abortError());
      tlsConnector.dispose();
      // The resets run before the agent tears its connections down.
      await resets.drain();
      await agent.destroy().catch(() => {});
      await resets.drain();
    },
  };
}

function createPinnedConnectDispatcher(
  opts: PinnedProxyDispatcherOptions,
  pinnedAddress: string
): PinnedDispatcher {
  const { originalHostname } = opts;
  const lifecycle = new AbortController();
  const resets = createPendingResetTracker();
  const hop = createConnectTunnelHop(opts.proxy, { resetTracker: resets });
  const endpointConnector = createTrackedConnector(buildConnector({}), { resetTracker: resets });
  const connectTimeoutMessage = "Pinned proxy CONNECT timed out";

  const connect = (rawOptions: unknown, callback: ConnectorCallback) => {
    const options = rawOptions as ConnectorOptions;
    const mismatch = hostnameMismatch(options, originalHostname);
    if (mismatch) return callback(mismatch, null);
    const entryCancel = tunnelCancellationError(opts, lifecycle.signal, connectTimeoutMessage);
    if (entryCancel) return callback(sanitizeProxyError(entryCancel, opts.proxyUrl), null);
    const pinnedAuthority = `${formatAddressForUrl(pinnedAddress)}:${destinationPort(options)}`;
    let done = false;
    // A cancel resets the proxy hop (`hop.open`'s cancel) and reports its cause here; an upgraded
    // tunnel is past `settle()` and owned by handshakeOverTunnel / the agent instead.
    let cancelConnect: (cause: Error) => void = () => {};
    const unwatch = watchSignals([opts.signal, lifecycle.signal], () =>
      cancelConnect(abortError())
    );
    const timer = deadlineTimer(opts, () =>
      cancelConnect(tunnelTimeoutError(connectTimeoutMessage))
    );
    const settle = () => {
      done = true;
      clearTimeout(timer);
      unwatch();
    };
    cancelConnect = hop.open(pinnedAuthority, "pinned destination", (error, tunnel) => {
      if (done) return dropSocket(tunnel);
      settle();
      if (error || !tunnel) {
        const cause = tunnelCancellationError(opts, lifecycle.signal, connectTimeoutMessage);
        // Proxy hop only: destination TLS errors go through handshakeOverTunnel untouched.
        return callback(mapProxyHopError(cause ?? error ?? abortError(), opts.proxyUrl), null);
      }
      const reset = hop.resetTunnelSoon;
      if (options.protocol !== "https:") {
        return handOffSocket(
          tunnel,
          opts,
          lifecycle.signal,
          connectTimeoutMessage,
          callback,
          reset
        );
      }
      handshakeOverTunnel(
        endpointConnector,
        options,
        tunnel,
        opts,
        lifecycle.signal,
        callback,
        reset
      );
    });
  };

  const agent = new Agent({ ...SINGLE_USE_OPTIONS, connect: connect as never });
  return {
    dispatcher: agent,
    // Non-destructive: a streamed response body keeps its tunnel (and, over an `h2` proxy, the
    // proxy session under it) until it drains; only then are the proxy clients closed. A reset
    // still owed to a cancelled tunnel runs first, so a graceful close never FINs its hop.
    close: async () => {
      try {
        await agent.close();
      } finally {
        await resets.drain();
        await hop.close();
        endpointConnector.dispose();
      }
    },
    destroy: async () => {
      lifecycle.abort();
      hop.cancelAll(abortError());
      endpointConnector.cancelAll(abortError());
      // The resets run before the agent tears its connections down.
      await resets.drain();
      await agent.destroy().catch(() => {});
      await resets.drain();
      endpointConnector.dispose();
    },
  };
}

/**
 * Single-use dispatcher that makes the proxy connect to one validated IP: SOCKS5 gets the IP as
 * the destination address (ATYP 1/4), an HTTP(S) proxy gets `CONNECT <ip>:<port>`. TLS SNI,
 * certificate verification and the `Host` header use `originalHostname`.
 */
export function createPinnedProxyDispatcher(opts: PinnedProxyDispatcherOptions): PinnedDispatcher {
  if (!opts.addresses.length) throw new Error("No validated address to pin");
  const pinnedAddress = selectPinnedAddress(
    opts.addresses,
    opts.proxy.familyDirective,
    opts.attempt
  );
  if (opts.proxy.protocol === "socks5:") return createPinnedSocksDispatcher(opts, pinnedAddress);
  if (opts.proxy.protocol === "http:" || opts.proxy.protocol === "https:") {
    return createPinnedConnectDispatcher(opts, pinnedAddress);
  }
  throw new ProxyPolicyError(`Unsupported proxy protocol ${opts.proxy.protocol} for IP pinning`);
}
