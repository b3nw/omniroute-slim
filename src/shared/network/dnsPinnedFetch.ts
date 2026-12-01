import net, { type LookupFunction } from "node:net";
import dns from "node:dns";
import { Agent, type buildConnector, type Dispatcher } from "undici";
import {
  OutboundUrlGuardError,
  parseAndValidatePublicUrl,
} from "@/shared/network/outboundUrlGuard";
// Pure-JS twin of net.isIP (same verdicts); already warm from the URL guard check.
import { ipVersion as isIP } from "@/shared/network/privateHost";
import {
  abortError,
  buildTcpFirstTlsConnector,
  createPendingResetTracker,
  createTrackedConnector,
  resolveBackingSocket,
  SINGLE_USE_OPTIONS,
  trackUntilClose,
} from "@/shared/network/socketResetTracker";

/**
 * Shared DNS-resolve primitives (#12569), used by the `public-only` host check in
 * `safeOutboundFetch.ts`: bounded lookups, public-address validation of every answer, and the
 * single-use direct dispatcher that pins the validated addresses at the TCP/TLS connect
 * boundary. Upstream also hosts `createPinnedFetch` here; in this tree it still lives in
 * `remoteImageFetch.ts`.
 */

export interface DnsLookupResult {
  address: string;
  family: number;
}

/**
 * Minimal DNS lookup contract — matches the shape returned by
 * `node:dns/promises`.lookup(host, { all: true }). Exposed as an option so
 * tests can inject a fake resolver without touching real DNS. A resolver that does network I/O
 * (the DoH resolver) should stop when `options.signal` aborts.
 */
export type DnsLookup = (
  hostname: string,
  options?: { signal?: AbortSignal }
) => Promise<DnsLookupResult[]>;

export const defaultDnsLookup: DnsLookup = (hostname) =>
  dns.promises.lookup(hostname, { all: true });

/** Strip literal IPv6 brackets: "[::1]" -> "::1". */
export function bareHostname(hostname: string): string {
  return hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
}

/** An address as it appears in a URL authority: IPv6 literals get brackets. */
export function formatAddressForUrl(address: string): string {
  return address.includes(":") ? `[${address}]` : address;
}

/**
 * Resolve every DNS answer for a hostname, short-circuiting for an IP literal (which needs no
 * lookup — it already IS the connect-time address). Fails closed: a lookup error or an empty
 * answer set throws rather than being treated as "no restriction applies".
 */
export async function resolveHostnameAddresses(
  hostname: string,
  lookup: DnsLookup = defaultDnsLookup,
  signal?: AbortSignal
): Promise<DnsLookupResult[]> {
  const bare = bareHostname(hostname);
  if (!bare) return [];
  const literalFamily = isIP(bare);
  if (literalFamily) return [{ address: bare, family: literalFamily }];
  const resolved = await lookup(bare, signal ? { signal } : undefined);
  if (!Array.isArray(resolved) || !resolved.length) {
    throw Object.assign(new Error(`Host "${bare}" could not be resolved`), { code: "ENODATA" });
  }
  return resolved;
}

/** Thrown by `lookupWithDeadline` when the caller's signal aborts the lookup. */
export class LookupAbortedError extends Error {
  constructor(host: string, cause: unknown) {
    super(`Lookup of "${host}" was aborted`);
    this.name = "LookupAbortedError";
    if (cause !== undefined) {
      (this as Error & { cause?: unknown }).cause = cause;
    }
  }
}

/** Thrown by `lookupWithDeadline` when the lookup outlives its `timeoutMs`. */
export class LookupTimedOutError extends Error {
  constructor(host: string) {
    super(`Lookup of "${host}" timed out`);
    this.name = "LookupTimedOutError";
  }
}

/**
 * Run a lookup that gives up after `timeoutMs` or when `signal` aborts, whichever comes first.
 * The lookup receives its own signal, aborted before the returned promise rejects (timeout,
 * caller abort, or the lookup's own failure), so network resolvers — including a sibling A/AAAA
 * query still in flight when the other one failed — stop too. A fulfilled lookup is not aborted.
 */
export function lookupWithDeadline(
  host: string,
  lookup: DnsLookup | undefined,
  timeoutMs: number,
  signal: AbortSignal | null | undefined
): Promise<DnsLookupResult[]> {
  return new Promise((resolve, reject) => {
    const lookupController = new AbortController();
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (run: () => void, abortLookup = true) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (abortLookup) lookupController.abort();
      run();
    };
    const onAbort = () => finish(() => reject(new LookupAbortedError(host, signal?.reason)));
    if (signal?.aborted) return onAbort();
    timer = setTimeout(
      () => finish(() => reject(new LookupTimedOutError(host))),
      Math.max(0, timeoutMs)
    );
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
    resolveHostnameAddresses(host, lookup, lookupController.signal).then(
      (addresses) => finish(() => resolve(addresses), false),
      (error) => finish(() => reject(error))
    );
  });
}

const TRANSIENT_DNS_CODES = new Set(["EAI_AGAIN", "ETIMEDOUT", "ESERVFAIL", "TRY_AGAIN"]);

/** True for resolver failures worth retrying (temporary), false for NXDOMAIN / empty answers. */
export function isTransientDnsError(error: unknown): boolean {
  const code = error && typeof error === "object" ? (error as { code?: unknown }).code : undefined;
  return typeof code === "string" && TRANSIENT_DNS_CODES.has(code);
}

/** Thrown when a resolved address is not a public destination. */
export class PrivateAddressError extends Error {
  readonly host: string;
  constructor(host: string, cause: unknown) {
    super(`Host "${host}" resolves to a private or local address`);
    this.name = "PrivateAddressError";
    this.host = host;
    (this as Error & { cause?: unknown }).cause = cause;
  }
}

/**
 * Every answer must be a public address: one private, metadata, mapped, NAT64, 6to4 or reserved
 * answer rejects the whole set (an attacker can mix one into an otherwise public answer).
 */
export function assertPublicAddresses(
  host: string,
  protocol: string,
  addresses: DnsLookupResult[]
): DnsLookupResult[] {
  if (!addresses.length) throw new PrivateAddressError(host, undefined);
  for (const { address } of addresses) {
    if (typeof address !== "string" || isIP(address) === 0) {
      throw new PrivateAddressError(host, new Error("resolver returned a non-IP answer"));
    }
    try {
      parseAndValidatePublicUrl(`${protocol}//${formatAddressForUrl(address)}/`);
    } catch (error) {
      if (error instanceof OutboundUrlGuardError) throw new PrivateAddressError(host, error);
      throw error;
    }
  }
  return addresses.map(({ address }) => ({ address, family: isIP(address) }));
}

/** A per-request dispatcher: `close()` once the response is handed back, `destroy()` on error. */
export interface PinnedDispatcher {
  dispatcher: Dispatcher;
  close: () => Promise<void>;
  destroy: () => Promise<void>;
}

/**
 * Single-use direct agent whose connector tracks its sockets: undici owns a socket only once its
 * connect settles, so `destroy()` itself resets (RST) a TCP/TLS handshake still in flight — and
 * every connection already handed out — instead of leaving it open until undici's ~10s connect
 * timeout. `close()` stays graceful: it never resets anything.
 */
function createTrackedDirectDispatcher(options?: { lookup?: LookupFunction }): PinnedDispatcher {
  const resets = createPendingResetTracker();
  const activeSockets = new Set<net.Socket>();
  // The connector schedules an overdue connect's reset into `resets` too, so close() and
  // destroy() wait for it.
  const tracked = createTrackedConnector(
    buildTcpFirstTlsConnector({ ...options, resetTracker: resets }),
    { resetTracker: resets }
  );
  const connect: buildConnector.connector = (opts, callback) =>
    tracked.connect(opts, (...args) => {
      const socket = args[1];
      const backing = socket ? resolveBackingSocket(socket) : null;
      if (backing instanceof net.Socket) trackUntilClose(activeSockets, backing);
      callback(...args);
    });
  const agent = new Agent({ ...SINGLE_USE_OPTIONS, connect });
  return {
    dispatcher: agent,
    close: async () => {
      try {
        await agent.close();
      } finally {
        await resets.drain();
        tracked.dispose();
      }
    },
    destroy: async () => {
      const cause = abortError("The pinned direct connection was destroyed");
      for (const socket of [...activeSockets]) void resets.schedule(socket, cause);
      activeSockets.clear();
      tracked.cancelAll(cause);
      tracked.dispose();
      // The resets run before the agent tears its connections down (a FIN).
      await resets.drain();
      await agent.destroy().catch(() => {});
    },
  };
}

/** Clean single-use direct agent, for an IP-literal destination (no lookup happens at all). */
export function createSingleUseDirectDispatcher(): PinnedDispatcher {
  return createTrackedDirectDispatcher();
}

/**
 * Single-use direct agent whose connect-time lookup can only return the already-validated
 * addresses for `hostname`, closing the DNS-rebinding window between the check and the connect.
 * The TLS servername and `Host` header still come from the URL, so certificate verification is
 * unchanged. A lookup for any other name fails closed.
 */
export function createPinnedDirectDispatcher(
  hostname: string,
  addresses: DnsLookupResult[]
): PinnedDispatcher {
  const expected = bareHostname(hostname).toLowerCase();
  const pinned = addresses.map(({ address, family }) => ({ address, family }));
  const lookup: LookupFunction = (requested, options, callback) => {
    if (bareHostname(String(requested)).toLowerCase() !== expected || !pinned.length) {
      const error = Object.assign(new Error(`Pinned lookup refused for "${requested}"`), {
        code: "ENOTFOUND",
      });
      callback(error, "", 0);
      return;
    }
    const wanted = options?.family === 4 || options?.family === 6 ? options.family : 0;
    const candidates = wanted ? pinned.filter((entry) => entry.family === wanted) : pinned;
    if (!candidates.length) {
      const error = Object.assign(new Error(`No pinned IPv${wanted} address for "${requested}"`), {
        code: "ENOTFOUND",
      });
      callback(error, "", 0);
      return;
    }
    if (options?.all) {
      (callback as unknown as (err: null, list: DnsLookupResult[]) => void)(null, candidates);
      return;
    }
    callback(null, candidates[0].address, candidates[0].family);
  };
  return createTrackedDirectDispatcher({ lookup });
}
