import { fetch as undiciFetch } from "undici";
import {
  getOriginalFetch,
  isRuntimeGlobalFetch,
  resolveEffectiveProxyRoute,
  runWithProxyContext,
} from "@omniroute/open-sse/utils/proxyFetch.ts";
import { captureActiveProviderFetch } from "@omniroute/open-sse/utils/providerRequestLogging.ts";
import type { EffectiveOutboundRoute } from "@omniroute/open-sse/utils/proxyRoute.ts";
import { FetchTimeoutError, fetchWithTimeout } from "@/shared/utils/fetchTimeout";
import { isAutomatedTestProcess } from "@/shared/utils/testProcess";
import {
  assertPublicAddresses,
  bareHostname,
  createPinnedDirectDispatcher,
  createSingleUseDirectDispatcher,
  defaultDnsLookup,
  isTransientDnsError,
  LookupAbortedError,
  LookupTimedOutError,
  lookupWithDeadline,
  PrivateAddressError,
  type DnsLookup,
  type DnsLookupResult,
  type PinnedDispatcher,
} from "@/shared/network/dnsPinnedFetch";
import {
  assertProxyFamilySupported,
  configuredFamilyProxyUrl,
  createPinnedProxyDispatcher,
  createProxiedDohLookup,
  isTrustedPublicEgressRoute,
  parseActiveProxyUrl,
  ProxyPolicyError,
  PUBLIC_ONLY_REMOTE_DNS_URL_ENV,
  resolveRemoteDnsUrl,
  sanitizeProxyError,
  TRUSTED_EGRESS_PROXIES_ENV,
} from "@/shared/network/safeOutboundProxyPolicy";
import {
  OutboundUrlGuardError,
  type OutboundUrlGuardMode,
  parseAndValidateNonMetadataUrl,
  parseAndValidatePublicUrl,
  parseOutboundUrl,
} from "@/shared/network/outboundUrlGuard";
// Pure-JS, verdict-identical to net.isIP, and already warm from the URL guard: the literal check
// runs inside the request budget, where a cold net.isIP costs several milliseconds.
import { ipVersion } from "@/shared/network/privateHost";

const DEFAULT_IDEMPOTENT_METHODS = ["GET", "HEAD", "OPTIONS", "PUT", "DELETE"];

// Some upstream providers (Cerebras, Cloudflare AI, Groq observed in practice) routinely take
// close to 5s to answer a lightweight /models probe, which is indistinguishable from a real
// outage under the previous fixed 5000ms budget — the connection flaps between "active" and
// "error" in the dashboard/topology view purely from being near the edge of the timeout, not
// from any real failure. Configurable via env so it can be tuned per-deployment without a code
// change; default raised from 5000ms to 8000ms to give slow-but-healthy providers headroom.
function resolveProbeTimeoutMs(): number {
  const parsed = parseInt(process.env.OMNIROUTE_PROVIDER_PROBE_TIMEOUT_MS || "", 10);
  return Number.isFinite(parsed) && parsed >= 1000 ? parsed : 8000;
}
const PROVIDER_PROBE_TIMEOUT_MS = resolveProbeTimeoutMs();

export type SafeOutboundFetchGuard = OutboundUrlGuardMode;
export type SafeOutboundFetchErrorCode =
  "INVALID_URL" | "URL_GUARD_BLOCKED" | "TIMEOUT" | "REDIRECT_BLOCKED" | "NETWORK_ERROR";

export interface SafeOutboundFetchRetryOptions {
  attempts?: number;
  backoffMs?: number | number[];
  methods?: string[];
  statusCodes?: number[];
}

export interface SafeOutboundFetchOptions extends RequestInit {
  timeoutMs?: number;
  allowRedirect?: boolean;
  retry?: SafeOutboundFetchRetryOptions | false;
  guard?: SafeOutboundFetchGuard;
  proxyConfig?: unknown;
  /** Bypass the global proxy/TLS patched fetch and use the native Node.js
   *  fetch directly. Use when a provider endpoint has compatibility issues
   *  with the undici dispatcher layer. */
  bypassProxyPatch?: boolean;
  /** Resolver used by the `public-only` host check on direct routes; tests inject a fake one. */
  dnsLookup?: DnsLookup;
  /**
   * Resolver for `public-only` hostnames on a forward-proxy route. It must resolve the way the
   * proxy would (never via the local resolver); every answer is still validated and the proxy
   * is pinned to a validated IP. Overrides OMNIROUTE_PUBLIC_ONLY_REMOTE_DNS_URL when set.
   */
  remoteDnsLookup?: DnsLookup;
}

type SafeOutboundFetchPresetMap = {
  validationRead: SafeOutboundFetchOptions;
  validationWrite: SafeOutboundFetchOptions;
  modelsProbe: SafeOutboundFetchOptions;
  modelsDiscovery: SafeOutboundFetchOptions;
  modelsPagination: SafeOutboundFetchOptions;
};

export const SAFE_OUTBOUND_FETCH_PRESETS: SafeOutboundFetchPresetMap = {
  validationRead: {
    timeoutMs: PROVIDER_PROBE_TIMEOUT_MS,
    allowRedirect: false,
    retry: {
      attempts: 2,
      backoffMs: [150],
      methods: ["GET", "HEAD"],
    },
  },
  validationWrite: {
    timeoutMs: 15000,
    allowRedirect: false,
    retry: false,
  },
  modelsProbe: {
    timeoutMs: PROVIDER_PROBE_TIMEOUT_MS,
    allowRedirect: false,
    retry: {
      attempts: 2,
      backoffMs: [150],
      methods: ["GET", "HEAD"],
    },
  },
  modelsDiscovery: {
    timeoutMs: 10000,
    allowRedirect: false,
    retry: {
      attempts: 2,
      backoffMs: [200],
      methods: ["GET", "HEAD"],
    },
  },
  modelsPagination: {
    timeoutMs: 15000,
    allowRedirect: false,
    retry: {
      attempts: 2,
      backoffMs: [250],
      methods: ["GET", "HEAD"],
    },
  },
};

type SafeOutboundFetchErrorInit = {
  code: SafeOutboundFetchErrorCode;
  url: string;
  method: string;
  attempts: number;
  isRetryable: boolean;
  timeoutMs?: number;
  status?: number;
  location?: string | null;
  cause?: unknown;
};

export class SafeOutboundFetchError extends Error {
  code: SafeOutboundFetchErrorCode;
  url: string;
  method: string;
  attempts: number;
  isRetryable: boolean;
  timeoutMs?: number;
  status?: number;
  location?: string | null;

  constructor(message: string, init: SafeOutboundFetchErrorInit) {
    super(message);
    this.name = "SafeOutboundFetchError";
    this.code = init.code;
    this.url = init.url;
    this.method = init.method;
    this.attempts = init.attempts;
    this.isRetryable = init.isRetryable;
    this.timeoutMs = init.timeoutMs;
    this.status = init.status;
    this.location = init.location ?? null;
    if (init.cause !== undefined) {
      (this as Error & { cause?: unknown }).cause = init.cause;
    }
  }
}

function normalizeMethod(method?: string) {
  return (method || "GET").toUpperCase();
}

function normalizeUrl(input: string | URL) {
  try {
    return parseOutboundUrl(input);
  } catch (error) {
    if (error instanceof OutboundUrlGuardError) {
      throw new SafeOutboundFetchError(error.message, {
        code: error.code === "OUTBOUND_URL_INVALID" ? "INVALID_URL" : "URL_GUARD_BLOCKED",
        url: error.url,
        method: "GET",
        attempts: 1,
        isRetryable: false,
        cause: error,
      });
    }
    throw new SafeOutboundFetchError(`Invalid outbound URL: ${String(input)}`, {
      code: "INVALID_URL",
      url: String(input),
      method: "GET",
      attempts: 1,
      isRetryable: false,
      cause: error,
    });
  }
}

function applyUrlGuard(targetUrl: URL, guard: SafeOutboundFetchGuard, method: string) {
  if (guard === "none") return;

  try {
    // "public-only" rejects every private host; "block-metadata" (#5066) allows private/LAN
    // hosts but still rejects cloud-metadata / link-local endpoints.
    if (guard === "block-metadata") {
      parseAndValidateNonMetadataUrl(targetUrl);
    } else {
      parseAndValidatePublicUrl(targetUrl);
    }
  } catch (error) {
    if (error instanceof OutboundUrlGuardError) {
      throw new SafeOutboundFetchError(error.message, {
        code: error.code === "OUTBOUND_URL_INVALID" ? "INVALID_URL" : "URL_GUARD_BLOCKED",
        url: error.url,
        method,
        attempts: 1,
        isRetryable: false,
        cause: error,
      });
    }
    throw error;
  }
}

/** Upper bound for the `public-only` host lookup; the request's own timeout applies when shorter. */
const PUBLIC_HOST_LOOKUP_TIMEOUT_MS = 5000;
/** Redirect hops followed under a guard before the request is refused. */
const MAX_SAFE_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const DEADLINE_TIMER_SLACK_MS = 5;

/** Shared per-request state: one deadline covers lookups, attempts, backoff and redirects. */
interface RequestContext {
  guard: SafeOutboundFetchGuard;
  proxyConfig: unknown;
  bypassProxyPatch: boolean;
  dnsLookup?: DnsLookup;
  remoteDnsLookup?: DnsLookup;
  signal?: AbortSignal | null;
  timeoutMs?: number;
  deadline?: number;
  retry?: SafeOutboundFetchRetryOptions | false;
}

function remainingMs(ctx: RequestContext): number | undefined {
  return ctx.deadline !== undefined ? Math.max(0, ctx.deadline - Date.now()) : undefined;
}

/** Errors raised after the shared budget is already spent: never retried. */
const budgetSpentErrors = new WeakSet<SafeOutboundFetchError>();
/** Per-request dispatchers behind returned responses, destroyed when a response is discarded. */
const pinnedResponses = new WeakMap<Response, PinnedDispatcher>();

function budgetExhausted(
  ctx: RequestContext,
  targetUrl: URL,
  method: string,
  attempts: number,
  cause?: unknown
) {
  const error = new SafeOutboundFetchError(
    `Request to ${targetUrl.origin}${targetUrl.pathname} timed out after ${ctx.timeoutMs}ms`,
    {
      code: "TIMEOUT",
      url: targetUrl.toString(),
      method,
      attempts,
      timeoutMs: ctx.timeoutMs,
      isRetryable: true,
      cause,
    }
  );
  budgetSpentErrors.add(error);
  return error;
}

function guardBlocked(message: string, targetUrl: URL, method: string, cause?: unknown) {
  return new SafeOutboundFetchError(message, {
    code: "URL_GUARD_BLOCKED",
    url: targetUrl.toString(),
    method,
    attempts: 1,
    isRetryable: false,
    cause,
  });
}

function networkFailure(message: string, targetUrl: URL, method: string, cause: unknown) {
  return new SafeOutboundFetchError(message, {
    code: "NETWORK_ERROR",
    url: targetUrl.toString(),
    method,
    attempts: 1,
    isRetryable: false,
    cause,
  });
}

/** A caller abort during a lookup: same classification as a caller abort during the fetch. */
function lookupAborted(ctx: RequestContext, targetUrl: URL, method: string, cause: Error) {
  return new SafeOutboundFetchError(cause.message, {
    code: "TIMEOUT",
    url: targetUrl.toString(),
    method,
    attempts: 1,
    timeoutMs: ctx.timeoutMs,
    isRetryable: false,
    cause,
  });
}

/** A lookup that outlived its bound; never retried when that bound was the request budget. */
function lookupTimedOut(
  ctx: RequestContext,
  targetUrl: URL,
  method: string,
  cause: Error,
  lookupIsRequestBudget: boolean
) {
  const timeoutError = new SafeOutboundFetchError(cause.message, {
    code: "TIMEOUT",
    url: targetUrl.toString(),
    method,
    attempts: 1,
    timeoutMs: ctx.timeoutMs ?? PUBLIC_HOST_LOOKUP_TIMEOUT_MS,
    isRetryable: !ctx.signal?.aborted,
    cause,
  });
  // The lookup ran out the request's own budget; nothing is left for a retry.
  if (lookupIsRequestBudget) budgetSpentErrors.add(timeoutError);
  return timeoutError;
}

/**
 * `public-only` judges the URL's host name, and a name can point at a private address. Resolve
 * it (on every attempt) and refuse it when any answer is private, so an attacker-owned name that
 * resolves to loopback, the LAN or a metadata address does not get past a check that only reads
 * the spelling. Fails closed: a lookup error, an empty answer or a timeout stops the request
 * before any connection. The lookup is bounded by what is left of the request budget (capped at
 * PUBLIC_HOST_LOOKUP_TIMEOUT_MS) and follows the caller's abort signal.
 */
async function resolvePublicAddresses(
  ctx: RequestContext,
  targetUrl: URL,
  method: string,
  lookup: DnsLookup,
  proxyUrl?: string
): Promise<DnsLookupResult[]> {
  const host = bareHostname(targetUrl.hostname);
  const remaining = remainingMs(ctx);
  if (remaining !== undefined && remaining <= 0) throw budgetExhausted(ctx, targetUrl, method, 1);
  const lookupIsRequestBudget =
    remaining !== undefined && remaining <= PUBLIC_HOST_LOOKUP_TIMEOUT_MS;

  let addresses: DnsLookupResult[];
  try {
    addresses = await lookupWithDeadline(
      host,
      lookup,
      remaining !== undefined
        ? Math.min(remaining, PUBLIC_HOST_LOOKUP_TIMEOUT_MS)
        : PUBLIC_HOST_LOOKUP_TIMEOUT_MS,
      ctx.signal
    );
  } catch (error) {
    if (error instanceof LookupAbortedError) throw lookupAborted(ctx, targetUrl, method, error);
    if (error instanceof LookupTimedOutError) {
      throw lookupTimedOut(ctx, targetUrl, method, error, lookupIsRequestBudget);
    }
    const sanitized = sanitizeProxyError(error, proxyUrl);
    throw new SafeOutboundFetchError(`DNS resolution failed for "${host}": ${sanitized.message}`, {
      code: "NETWORK_ERROR",
      url: targetUrl.toString(),
      method,
      attempts: 1,
      isRetryable: isTransientDnsError(error),
      cause: sanitized,
    });
  }

  try {
    addresses = assertPublicAddresses(host, targetUrl.protocol, addresses);
  } catch (error) {
    if (error instanceof PrivateAddressError) {
      throw guardBlocked(error.message, targetUrl, method, error);
    }
    throw error;
  }

  const left = remainingMs(ctx);
  if (left !== undefined && left <= 0) throw budgetExhausted(ctx, targetUrl, method, 1);
  return addresses;
}

function resolveRoute(ctx: RequestContext, targetUrl: URL, method: string) {
  try {
    return resolveEffectiveProxyRoute(targetUrl.toString(), {
      proxyConfig: ctx.proxyConfig,
      bypassProxyPatch: ctx.bypassProxyPatch,
    });
  } catch (error) {
    const sanitized = sanitizeProxyError(error);
    throw networkFailure(
      `Invalid proxy configuration: ${sanitized.message}`,
      targetUrl,
      method,
      sanitized
    );
  }
}

function untrustedProxyBlocked(route: EffectiveOutboundRoute, targetUrl: URL, method: string) {
  const host = bareHostname(targetUrl.hostname);
  const via =
    route.kind === "relay"
      ? `${route.relayType} relay`
      : `${route.kind === "proxy" ? route.protocol.replace(":", "") : "unknown"} proxy`;
  const remoteDnsHint =
    route.kind === "proxy"
      ? `, or set ${PUBLIC_ONLY_REMOTE_DNS_URL_ENV} so the destination is resolved through the proxy and pinned to a validated public IP`
      : "";
  return guardBlocked(
    `public-only request to "${host}" blocked: the ${via} would resolve the hostname itself, so ` +
      `its destination address cannot be validated. List the exact proxy in ` +
      `${TRUSTED_EGRESS_PROXIES_ENV} if it enforces public-only egress${remoteDnsHint}.`,
    targetUrl,
    method
  );
}

function remoteResolverFor(ctx: RequestContext, proxyUrl: string, targetUrl: URL, method: string) {
  if (ctx.remoteDnsLookup) return ctx.remoteDnsLookup;
  let dohUrl: URL | null;
  try {
    dohUrl = resolveRemoteDnsUrl();
  } catch (error) {
    if (error instanceof ProxyPolicyError) throw guardBlocked(error.message, targetUrl, method);
    throw error;
  }
  return dohUrl ? createProxiedDohLookup(dohUrl, proxyUrl) : null;
}

/**
 * The `?family=` proxy-host check on every proxied path, inside the request deadline and signal:
 * abort/timeout keep that classification; a real mismatch is a redacted NETWORK_ERROR.
 */
async function checkProxyFamilyBudget(
  ctx: RequestContext,
  proxyUrl: string,
  targetUrl: URL,
  method: string
) {
  let lookupIsRequestBudget = false;
  try {
    const proxy = parseActiveProxyUrl(proxyUrl);
    if (ctx.signal?.aborted) throw new LookupAbortedError(proxy.hostname, ctx.signal.reason);
    const remaining = remainingMs(ctx);
    if (remaining !== undefined && remaining <= 0) throw budgetExhausted(ctx, targetUrl, method, 1);
    lookupIsRequestBudget = remaining !== undefined && remaining <= PUBLIC_HOST_LOOKUP_TIMEOUT_MS;
    await assertProxyFamilySupported(proxy, {
      timeoutMs: Math.min(remaining ?? Infinity, PUBLIC_HOST_LOOKUP_TIMEOUT_MS),
      signal: ctx.signal,
    });
    if (ctx.signal?.aborted) throw new LookupAbortedError(proxy.hostname, ctx.signal.reason);
    const left = remainingMs(ctx);
    if (left !== undefined && left <= 0) throw budgetExhausted(ctx, targetUrl, method, 1);
    return proxy;
  } catch (error) {
    if (error instanceof SafeOutboundFetchError) throw error;
    if (error instanceof LookupAbortedError) throw lookupAborted(ctx, targetUrl, method, error);
    if (error instanceof LookupTimedOutError) {
      throw lookupTimedOut(ctx, targetUrl, method, error, lookupIsRequestBudget);
    }
    const clean = sanitizeProxyError(error, proxyUrl);
    throw networkFailure(`Proxy pre-check failed: ${clean.message}`, targetUrl, method, clean);
  }
}

type SendFn = (fetchFn?: typeof globalThis.fetch) => Promise<Response>;

/**
 * Send via undici fetch on a per-request dispatcher; an active `runWithCapture` still logs it. An
 * abort (also mid-body) destroys the dispatcher BEFORE undici's own listener closes the tunnel.
 */
async function sendPinned(pinned: PinnedDispatcher, send: SendFn, proxyUrl?: string) {
  let fetchSignal: AbortSignal | null | undefined;
  const onAbort = () => void pinned.destroy().catch(() => {});
  const detachAbort = () => fetchSignal?.removeEventListener("abort", onAbort);
  const fetchFn = (async (input: string, init: RequestInit) => {
    await captureActiveProviderFetch(input, init);
    const signal = (fetchSignal = init.signal);
    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
      if (signal.aborted) onAbort();
    }
    const pinnedInit = { ...(init as object), dispatcher: pinned.dispatcher } as never;
    try {
      return await undiciFetch(input, pinnedInit);
    } catch (error) {
      // That destroy can reject the request first (ClientDestroyedError): still an abort.
      if (!signal?.aborted || (error as Error)?.name === "AbortError") throw error;
      throw Object.assign(new Error("The operation was aborted"), { name: "AbortError" });
    }
  }) as unknown as typeof globalThis.fetch;
  let response: Response;
  try {
    response = await send(fetchFn);
  } catch (error) {
    detachAbort();
    // Only a cancel resets the hop, and has by the time this rejects; a TLS error closes it (FIN).
    const cancelled = error instanceof FetchTimeoutError || !!fetchSignal?.aborted;
    await (cancelled ? pinned.destroy() : pinned.close()).catch(() => {});
    if (!proxyUrl || error instanceof FetchTimeoutError) throw error;
    throw sanitizeProxyError(error, proxyUrl);
  }
  pinnedResponses.set(response, pinned);
  // Non-blocking: sockets close once the body drains, so a streamed body is not cut off. The
  // abort listener stays until then: an abort mid-body still resets the hop.
  void pinned.close().then(detachAbort, detachAbort);
  return response;
}

async function dispatchPublicOnly(
  ctx: RequestContext,
  targetUrl: URL,
  method: string,
  attempt: number,
  send: SendFn,
  sendNormally: (familyChecked?: boolean) => Promise<Response>
): Promise<Response> {
  const host = bareHostname(targetUrl.hostname);
  const isLiteral = ipVersion(host) !== 0;
  const route = resolveRoute(ctx, targetUrl, method);

  if (route.kind === "direct") {
    // Always pin: the runtime fetch (or any wrapper over it) could divert the request. Only a
    // test runner's fetch mock is called as-is — never in production.
    const useTestFetchMock =
      !ctx.bypassProxyPatch &&
      process.env.NODE_ENV !== "production" &&
      isAutomatedTestProcess() &&
      !isRuntimeGlobalFetch(globalThis.fetch);
    if (isLiteral) {
      // The URL guard already proved this exact connect-time address is public.
      return useTestFetchMock
        ? sendNormally()
        : sendPinned(createSingleUseDirectDispatcher(), send);
    }
    const addresses = await resolvePublicAddresses(
      ctx,
      targetUrl,
      method,
      ctx.dnsLookup ?? defaultDnsLookup
    );
    return useTestFetchMock
      ? sendNormally()
      : sendPinned(createPinnedDirectDispatcher(host, addresses), send);
  }

  // Proxied/relay route: never resolve the destination locally. A validated IP literal tells
  // the proxy exactly where to go; an operator-trusted proxy enforces public-only itself.
  if (isLiteral || isTrustedPublicEgressRoute(route)) {
    if (route.kind !== "proxy") return sendNormally();
    await checkProxyFamilyBudget(ctx, route.proxyUrl, targetUrl, method);
    return sendNormally(true);
  }

  const remoteLookup =
    route.kind === "proxy" ? remoteResolverFor(ctx, route.proxyUrl, targetUrl, method) : null;
  if (route.kind !== "proxy" || !remoteLookup)
    throw untrustedProxyBlocked(route, targetUrl, method);

  const proxy = await checkProxyFamilyBudget(ctx, route.proxyUrl, targetUrl, method);
  const addresses = await resolvePublicAddresses(
    ctx,
    targetUrl,
    method,
    remoteLookup,
    route.proxyUrl
  );
  const pinned = createPinnedProxyDispatcher({
    proxy,
    proxyUrl: route.proxyUrl,
    originalHostname: host.toLowerCase(),
    addresses,
    attempt,
    deadline: ctx.deadline,
    signal: ctx.signal,
  });
  return sendPinned(pinned, send, route.proxyUrl);
}

function dispatchAttempt(
  ctx: RequestContext,
  targetUrl: URL,
  method: string,
  init: RequestInit,
  redirect: RequestRedirect,
  attempt: number
): Promise<Response> {
  const send: SendFn = (fetchFn) =>
    fetchWithTimeout(targetUrl.toString(), {
      ...init,
      method,
      redirect,
      signal: ctx.signal,
      timeoutMs: remainingMs(ctx) ?? ctx.timeoutMs,
      fetchFn,
    });
  const sendNormally = async (familyChecked = false) => {
    // When bypassing the proxy patch, use the original native fetch directly.
    if (ctx.bypassProxyPatch) return send(getOriginalFetch());
    if (!ctx.proxyConfig) return send();
    // runWithProxyContext's `?family=` check, run first within the budget (then served cached).
    const proxyUrl = configuredFamilyProxyUrl(ctx.proxyConfig);
    if (proxyUrl && !familyChecked) await checkProxyFamilyBudget(ctx, proxyUrl, targetUrl, method);
    return runWithProxyContext(ctx.proxyConfig, () => send(), {
      signal: ctx.signal,
      timeoutMs: remainingMs(ctx),
    });
  };

  if (ctx.guard !== "public-only") return sendNormally();
  return dispatchPublicOnly(ctx, targetUrl, method, attempt, send, sendNormally);
}

function getRetryConfig(retry: SafeOutboundFetchRetryOptions | false | undefined, method: string) {
  if (retry === false) {
    return {
      attempts: 1,
      shouldRetryMethod: false,
      statusCodes: new Set<number>(),
      backoffMs: [] as number[],
    };
  }

  const methods = new Set(
    (retry?.methods || DEFAULT_IDEMPOTENT_METHODS).map((value) => value.toUpperCase())
  );
  const attempts = Math.max(1, retry?.attempts || 1);
  const backoffMs = Array.isArray(retry?.backoffMs)
    ? retry?.backoffMs
    : typeof retry?.backoffMs === "number"
      ? [retry.backoffMs]
      : [];
  const statusCodes = new Set(retry?.statusCodes || []);

  return {
    attempts,
    shouldRetryMethod: methods.has(method),
    statusCodes,
    backoffMs,
  };
}

function getBackoffDelay(backoffMs: number[], attemptNumber: number) {
  if (backoffMs.length === 0) return 0;
  return backoffMs[Math.min(attemptNumber - 1, backoffMs.length - 1)] || 0;
}

/**
 * Backoff before the next attempt; a caller abort (before or during it) ends the request instead.
 * The timer stays ref'd (it may be all that keeps a short-lived process alive) and is cleared.
 */
function waitBackoff(ms: number, ctx: RequestContext, url: URL, method: string, attempt: number) {
  const signal = ctx.signal;
  const message = `Request to ${url.origin}${url.pathname} was aborted during retry backoff`;
  const aborted = () =>
    new SafeOutboundFetchError(message, {
      code: "TIMEOUT",
      url: url.toString(),
      method,
      attempts: attempt,
      timeoutMs: ctx.timeoutMs,
      isRetryable: false,
      cause: signal?.reason,
    });
  if (signal?.aborted) return Promise.reject(aborted());
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(aborted());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function cancelResponseBody(response: Response) {
  try {
    await response.body?.cancel();
  } catch {
    // Ignore body cancellation errors when preparing a retry.
  }
}

/** Drop a response we will not return: reset its dispatcher before a body cancel can FIN it. */
async function discardResponse(response: Response) {
  const pinned = pinnedResponses.get(response);
  if (pinned) await pinned.destroy().catch(() => {});
  await cancelResponseBody(response);
}

function normalizeFetchFailure(
  error: unknown,
  targetUrl: string,
  method: string,
  attempts: number,
  configuredTimeoutMs: number | undefined,
  signal: AbortSignal | null | undefined
): SafeOutboundFetchError {
  if (error instanceof SafeOutboundFetchError) {
    error.attempts = attempts;
    return error;
  }

  const message = error instanceof Error ? error.message : String(error);
  const code = error && typeof error === "object" ? (error as { code?: string }).code : undefined;
  // Also runWithProxyContext's proxy family check, stopped by a caller abort or the deadline.
  if (error instanceof FetchTimeoutError || /^PROXY_FAMILY_(ABORTED|TIMEOUT)$/.test(code ?? "")) {
    // An attempt may run with only the remainder of the budget; report the caller's timeout.
    return new SafeOutboundFetchError(message, {
      code: "TIMEOUT",
      url: targetUrl,
      method,
      attempts,
      timeoutMs: configuredTimeoutMs ?? (error as { timeoutMs?: number }).timeoutMs,
      isRetryable: !signal?.aborted && code !== "PROXY_FAMILY_ABORTED",
      cause: error,
    });
  }

  return new SafeOutboundFetchError(message || `Outbound request failed for ${targetUrl}`, {
    code: "NETWORK_ERROR",
    url: targetUrl,
    method,
    attempts,
    isRetryable: code !== "PROXY_UNREACHABLE",
    cause: error,
  });
}

async function fetchWithRetries(
  ctx: RequestContext,
  targetUrl: URL,
  method: string,
  init: RequestInit,
  redirect: RequestRedirect,
  blockRedirects: boolean
): Promise<Response> {
  const retryConfig = getRetryConfig(ctx.retry, method);
  // A retry that could not start before the deadline is not worth waiting for.
  const fitsInBudget = (delayMs: number) => {
    const remaining = remainingMs(ctx);
    return remaining === undefined || remaining > delayMs;
  };

  for (let attempt = 1; attempt <= retryConfig.attempts; attempt++) {
    const attemptTimeoutMs = remainingMs(ctx);
    if (attemptTimeoutMs !== undefined && attemptTimeoutMs <= 0) {
      throw budgetExhausted(ctx, targetUrl, method, attempt);
    }

    try {
      const response = await dispatchAttempt(ctx, targetUrl, method, init, redirect, attempt);

      if (blockRedirects && response.status >= 300 && response.status < 400) {
        const location = response.headers.get("location");
        await discardResponse(response);
        throw new SafeOutboundFetchError(
          `Redirect blocked for ${method} ${targetUrl.toString()} (${response.status})`,
          {
            code: "REDIRECT_BLOCKED",
            url: targetUrl.toString(),
            method,
            attempts: attempt,
            status: response.status,
            location,
            isRetryable: false,
          }
        );
      }

      // Hand back the response we already have when a retry cannot fit in the budget.
      const backoffDelay = getBackoffDelay(retryConfig.backoffMs, attempt);
      if (
        retryConfig.shouldRetryMethod &&
        attempt < retryConfig.attempts &&
        retryConfig.statusCodes.has(response.status) &&
        fitsInBudget(backoffDelay)
      ) {
        await discardResponse(response);
        // A caller abort here throws a non-retryable error that the catch below rethrows as is.
        await waitBackoff(backoffDelay, ctx, targetUrl, method, attempt);
        continue;
      }

      return response;
    } catch (error) {
      // A transport failure once the shared deadline has passed (e.g. a pinned SOCKS5 handshake
      // clamped to the remaining budget) is the request timing out, whichever timer fired first.
      // Timers may fire a millisecond or two early, hence the small slack.
      const deadlinePassed =
        ctx.deadline !== undefined &&
        Date.now() + DEADLINE_TIMER_SLACK_MS >= ctx.deadline &&
        !ctx.signal?.aborted;
      const normalizedError =
        deadlinePassed && !(error instanceof SafeOutboundFetchError)
          ? budgetExhausted(ctx, targetUrl, method, attempt, error)
          : normalizeFetchFailure(
              error,
              targetUrl.toString(),
              method,
              attempt,
              ctx.timeoutMs,
              ctx.signal
            );
      const backoffDelay = getBackoffDelay(retryConfig.backoffMs, attempt);
      const shouldRetry =
        retryConfig.shouldRetryMethod &&
        attempt < retryConfig.attempts &&
        normalizedError.isRetryable &&
        !budgetSpentErrors.has(normalizedError) &&
        fitsInBudget(backoffDelay);

      if (!shouldRetry) {
        throw normalizedError;
      }

      await waitBackoff(backoffDelay, ctx, targetUrl, method, attempt);
    }
  }

  throw new SafeOutboundFetchError(`Outbound request failed for ${targetUrl.toString()}`, {
    code: "NETWORK_ERROR",
    url: targetUrl.toString(),
    method,
    attempts: retryConfig.attempts,
    isRetryable: false,
  });
}

const BODY_HEADERS = ["content-length", "content-type", "content-encoding", "content-language"];
const CREDENTIAL_HEADERS = ["authorization", "cookie", "proxy-authorization"];

/** Fetch-spec method/body rewriting for a redirect hop, plus cross-origin credential stripping. */
function redirectRequest(status: number, method: string, init: RequestInit, from: URL, to: URL) {
  const headers = new Headers(init.headers);
  const next: RequestInit = { ...init, headers };
  let nextMethod = method;
  if (
    (status === 303 && method !== "GET" && method !== "HEAD") ||
    ((status === 301 || status === 302) && method === "POST")
  ) {
    nextMethod = "GET";
    delete next.body;
    delete (next as RequestInit & { duplex?: string }).duplex;
    for (const name of BODY_HEADERS) headers.delete(name);
  }
  if (to.origin !== from.origin) {
    for (const name of CREDENTIAL_HEADERS) headers.delete(name);
  }
  return { method: nextMethod, init: next };
}

/**
 * `allowRedirect` under a guard: follow 3xx by hand so every hop is re-checked — URL guard,
 * effective proxy route, DNS validation and pinning — inside the same deadline and signal.
 */
async function followRedirectsSafely(
  ctx: RequestContext,
  startUrl: URL,
  startMethod: string,
  startInit: RequestInit
): Promise<Response> {
  let currentUrl = startUrl;
  let method = startMethod;
  let init = startInit;
  for (let hops = 0; ; hops++) {
    const response = await fetchWithRetries(ctx, currentUrl, method, init, "manual", false);
    if (!REDIRECT_STATUSES.has(response.status)) return response;

    const location = response.headers.get("location");
    await discardResponse(response);
    const blocked = (reason: string) =>
      new SafeOutboundFetchError(
        `Redirect blocked for ${method} ${currentUrl.toString()} (${response.status}): ${reason}`,
        {
          code: "REDIRECT_BLOCKED",
          url: currentUrl.toString(),
          method,
          attempts: 1,
          status: response.status,
          location,
          isRetryable: false,
        }
      );
    if (!location) throw blocked("missing Location header");
    if (hops >= MAX_SAFE_REDIRECTS) throw blocked(`more than ${MAX_SAFE_REDIRECTS} redirects`);

    let nextUrl: URL;
    try {
      nextUrl = normalizeUrl(new URL(location, currentUrl));
    } catch (error) {
      if (error instanceof SafeOutboundFetchError) throw error;
      throw blocked("invalid Location header");
    }
    const next = redirectRequest(response.status, method, init, currentUrl, nextUrl);
    applyUrlGuard(nextUrl, ctx.guard, next.method);
    currentUrl = nextUrl;
    method = next.method;
    init = next.init;
  }
}

export async function safeOutboundFetch(url: string | URL, options: SafeOutboundFetchOptions = {}) {
  const targetUrl = normalizeUrl(url);
  const method = normalizeMethod(options.method);
  const {
    timeoutMs,
    allowRedirect = false,
    retry,
    guard = "none",
    proxyConfig,
    bypassProxyPatch = false,
    dnsLookup,
    remoteDnsLookup,
    signal,
    ...fetchOptions
  } = options;

  applyUrlGuard(targetUrl, guard, method);

  // One budget covers the public-only lookups, every attempt, the backoff between them and every
  // redirect hop, so a slow resolver cannot stretch the request past the caller's timeout.
  const ctx: RequestContext = {
    guard,
    proxyConfig,
    bypassProxyPatch,
    dnsLookup,
    remoteDnsLookup,
    signal,
    timeoutMs,
    retry,
    deadline: typeof timeoutMs === "number" && timeoutMs > 0 ? Date.now() + timeoutMs : undefined,
  };

  if (!allowRedirect) return fetchWithRetries(ctx, targetUrl, method, fetchOptions, "manual", true);
  if (guard === "none") {
    return fetchWithRetries(
      ctx,
      targetUrl,
      method,
      fetchOptions,
      fetchOptions.redirect ?? "follow",
      false
    );
  }
  return followRedirectsSafely(ctx, targetUrl, method, fetchOptions);
}

export function getSafeOutboundFetchErrorStatus(error: unknown) {
  if (!(error instanceof SafeOutboundFetchError)) return null;

  if (error.code === "TIMEOUT") return 504;
  if (
    error.code === "INVALID_URL" ||
    error.code === "URL_GUARD_BLOCKED" ||
    error.code === "REDIRECT_BLOCKED"
  ) {
    return 503;
  }

  return null;
}
