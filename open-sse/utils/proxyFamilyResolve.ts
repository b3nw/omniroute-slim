import dns from "node:dns/promises";
import { detectIpLiteralFamily, stripIpv6Brackets } from "./proxyFamily.ts";

export type FamilyLookupFn = (
  hostname: string
) => Promise<Array<{ address: string; family: number }>>;

const defaultLookup: FamilyLookupFn = (hostname) => dns.lookup(hostname, { all: true });

/** Positive family checks are trusted for 5 minutes (DNS TTLs are typically short). */
const FAMILY_CHECK_POSITIVE_TTL_MS = 300_000;
/** Negative results change fast (DNS provisioning) — only 2 seconds. */
const FAMILY_CHECK_NEGATIVE_TTL_MS = 2_000;

interface FamilyCheckCacheEntry {
  lookupFn: FamilyLookupFn;
  checkedAt: number;
  ok: boolean;
  message?: string;
}

/** Cached family-check results keyed by `${host}:${family}`. */
const familyCheckCache = new Map<string, FamilyCheckCacheEntry>();
/** In-flight family checks keyed by `${host}:${family}` — dedupes concurrent probes. */
const familyCheckInflight = new Map<string, Promise<void>>();

/**
 * Fail-closed guarantee for an IPv6-only (or IPv4-only) proxy given as a hostname:
 * refuse early if the hostname has no record in the required family. No-op for IP
 * literals (their family is intrinsic). Results are cached per (host, family,
 * lookupFn) and concurrent checks for the same key are single-flighted.
 */
export async function assertHostnameSupportsFamily(
  host: string,
  family: 4 | 6,
  lookupFn: FamilyLookupFn = defaultLookup
): Promise<void> {
  if (detectIpLiteralFamily(host) !== null) return;
  const cacheKey = `${host}:${family}`;
  const cached = familyCheckCache.get(cacheKey);
  if (cached && cached.lookupFn === lookupFn) {
    const ttl = cached.ok ? FAMILY_CHECK_POSITIVE_TTL_MS : FAMILY_CHECK_NEGATIVE_TTL_MS;
    if (Date.now() - cached.checkedAt < ttl) {
      if (!cached.ok) throw new Error(cached.message);
      return;
    }
    familyCheckCache.delete(cacheKey);
  }

  const inflight = familyCheckInflight.get(cacheKey);
  if (inflight) {
    await inflight;
    return;
  }

  const probe = (async () => {
    let records: Array<{ address: string; family: number }>;
    try {
      records = await lookupFn(stripIpv6Brackets(host));
    } catch (err) {
      const message = `[ProxyFamily] DNS resolution failed for ${host}; refusing to egress (fail-closed): ${
        err instanceof Error ? err.message : String(err)
      }`;
      familyCheckCache.set(cacheKey, { lookupFn, checkedAt: Date.now(), ok: false, message });
      throw new Error(message);
    }
    const hasFamily = records.some((r) => r.family === family);
    if (!hasFamily) {
      const message = `[ProxyFamily] Proxy host ${host} has no ${family === 6 ? "IPv6 (AAAA)" : "IPv4 (A)"} record; refusing ${
        family === 6 ? "IPv6" : "IPv4"
      }-only egress (fail-closed)`;
      familyCheckCache.set(cacheKey, { lookupFn, checkedAt: Date.now(), ok: false, message });
      throw new Error(message);
    }
    familyCheckCache.set(cacheKey, { lookupFn, checkedAt: Date.now(), ok: true });
  })();

  familyCheckInflight.set(cacheKey, probe);
  try {
    await probe;
  } finally {
    if (familyCheckInflight.get(cacheKey) === probe) {
      familyCheckInflight.delete(cacheKey);
    }
  }
}

export type ProxyFamilyBoundError = Error & {
  code: "PROXY_FAMILY_ABORTED" | "PROXY_FAMILY_TIMEOUT";
  cause?: unknown;
};

function familyBoundError(host: string, aborted: boolean, reason?: unknown): ProxyFamilyBoundError {
  const error = new Error(
    aborted
      ? `[ProxyFamily] Family check for ${host} was aborted`
      : `[ProxyFamily] Family check for ${host} timed out`
  ) as ProxyFamilyBoundError;
  error.code = aborted ? "PROXY_FAMILY_ABORTED" : "PROXY_FAMILY_TIMEOUT";
  if (aborted) {
    error.name = "AbortError";
    error.cause = reason;
  }
  return error;
}

export type FamilyCheckBounds = { timeoutMs?: number; signal?: AbortSignal | null };

/** Throw PROXY_FAMILY_ABORTED / PROXY_FAMILY_TIMEOUT when the caller already aborted or ran out. */
export function assertFamilyCheckBudgetLeft(host: string, bounds: FamilyCheckBounds = {}): void {
  if (bounds.signal?.aborted) throw familyBoundError(host, true, bounds.signal.reason);
  if (bounds.timeoutMs !== undefined && bounds.timeoutMs <= 0) {
    throw familyBoundError(host, false);
  }
}

/**
 * Fix one absolute deadline for a multi-step proxy decision (probe, family check, dispatch).
 * Throws at once on an aborted signal or a spent budget; the returned closure yields the
 * caller's signal plus whatever budget is left, so later steps never get a fresh window.
 */
export function createProxyDeadlineBounds(opts?: FamilyCheckBounds): () => FamilyCheckBounds {
  assertFamilyCheckBudgetLeft("proxy", opts);
  const deadline =
    typeof opts?.timeoutMs === "number" && Number.isFinite(opts.timeoutMs)
      ? Date.now() + opts.timeoutMs
      : undefined;
  return () => ({
    signal: opts?.signal,
    timeoutMs: deadline !== undefined ? Math.max(0, deadline - Date.now()) : undefined,
  });
}

/**
 * Run `start` bounded by `bounds`: on timeout or caller abort the signal handed to `start` is
 * aborted and the call rejects with PROXY_FAMILY_TIMEOUT / PROXY_FAMILY_ABORTED. A late result
 * or rejection of the abandoned work is absorbed, never unhandled. `host` must carry no
 * credentials — it goes into the error message.
 */
export function runWithProxyCheckBounds<T>(
  host: string,
  bounds: FamilyCheckBounds,
  start: (signal: AbortSignal | undefined) => Promise<T>
): Promise<T> {
  assertFamilyCheckBudgetLeft(host, bounds);
  const { timeoutMs, signal } = bounds;
  if (timeoutMs === undefined && !signal) return start(undefined);
  const deadline = timeoutMs !== undefined ? Date.now() + timeoutMs : undefined;
  return new Promise<T>((resolve, reject) => {
    const probeAc = new AbortController();
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (run: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      run();
    };
    const onAbort = () => {
      probeAc.abort(signal?.reason);
      finish(() => reject(familyBoundError(host, true, signal?.reason)));
    };
    if (timeoutMs !== undefined) {
      timer = setTimeout(() => {
        probeAc.abort();
        finish(() => reject(familyBoundError(host, false)));
      }, timeoutMs);
      timer.unref?.();
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    Promise.resolve()
      .then(() => {
        // A caller abort or a spent budget between this call and the microtask: never start.
        // Every early return leaves `settled` true, so the resolve below is a no-op.
        if (settled || probeAc.signal.aborted || signal?.aborted) {
          if (!settled) onAbort();
          return;
        }
        if (deadline !== undefined && deadline - Date.now() <= 0) {
          probeAc.abort();
          finish(() => reject(familyBoundError(host, false)));
          return;
        }
        return start(probeAc.signal);
      })
      .then(
        (value) => finish(() => resolve(value as T)),
        (error) => finish(() => reject(error))
      );
  });
}

/**
 * {@link assertHostnameSupportsFamily} bounded by a deadline and an abort signal. An already
 * aborted signal or a spent budget throws (PROXY_FAMILY_ABORTED / PROXY_FAMILY_TIMEOUT) before
 * any lookup starts; a late result of an abandoned lookup is absorbed, never unhandled.
 */
export async function assertHostnameSupportsFamilyBounded(
  host: string,
  family: 4 | 6,
  options: FamilyCheckBounds & { lookupFn?: FamilyLookupFn } = {}
): Promise<void> {
  const { timeoutMs, signal, lookupFn } = options;
  assertFamilyCheckBudgetLeft(host, options);
  if (detectIpLiteralFamily(host) !== null) return;
  return runWithProxyCheckBounds(host, { timeoutMs, signal }, () =>
    assertHostnameSupportsFamily(host, family, lookupFn)
  );
}

/** Test hook: drop all cached and in-flight family checks. */
export function __clearFamilyCheckCacheForTest(): void {
  familyCheckCache.clear();
  familyCheckInflight.clear();
}
