/**
 * proxyFallback.ts — Smart Proxy Fallback for Provider Validation
 *
 * When a direct fetch to a provider fails and no explicit proxy was configured,
 * this module automatically gathers proxy candidates from all available sources,
 * tests them in parallel against the provider URL, and returns the first working one.
 * Results are cached per target URL to avoid repeated probing without letting
 * a failed path poison a different endpoint on the same API host.
 */

import { fetch as undiciFetch } from "undici";
import { createProxyDispatcher, normalizeProxyUrl } from "./proxyDispatcher.ts";
import { resolveProxyForScopeFromRegistry, listProxies } from "@/lib/db/proxies";
import { listOneproxyProxies } from "@/lib/db/oneproxy";
import { isFeatureFlagEnabled } from "@/shared/utils/featureFlags";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface ProxyFallbackCandidate {
  url: string;
  proxyId?: string | null;
}

interface CacheEntry {
  candidate: ProxyFallbackCandidate | null;
  expiresAt: number;
}

interface ProxyShape {
  id?: string;
  proxyId?: string;
  type: string;
  host: string;
  port: number;
  username?: string;
  password?: string;
}

// ---------------------------------------------------------------------------
// Cache
// ---------------------------------------------------------------------------

const PROXY_FALLBACK_CACHE = new Map<string, CacheEntry>();
const CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes

type ProxyFallbackTestHooks = {
  getProxyCandidates?: (targetUrl?: string) => Promise<Array<string | ProxyFallbackCandidate>>;
  testSingleProxy?: (
    proxyUrl: string,
    targetUrl: string,
    timeoutMs?: number
  ) => Promise<{ ok: boolean; latencyMs: number | null }>;
};

let proxyFallbackTestHooks: ProxyFallbackTestHooks | null = null;

/**
 * Clear the in-memory proxy fallback cache.
 * Useful for testing or admin operations.
 */
export function clearProxyFallbackCache(): void {
  PROXY_FALLBACK_CACHE.clear();
}

export function __setProxyFallbackTestHooks(hooks: ProxyFallbackTestHooks | null): void {
  proxyFallbackTestHooks = hooks;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Build a full proxy URL string from a proxy record's fields.
 */
function proxyRecordToUrl(proxy: ProxyShape): string {
  const auth = proxy.username
    ? `${encodeURIComponent(proxy.username)}:${encodeURIComponent(proxy.password || "")}@`
    : "";
  return `${proxy.type}://${auth}${proxy.host}:${proxy.port}`;
}

function cacheKeyForTarget(targetHostname: string, targetUrl: string): string {
  try {
    const url = new URL(targetUrl);
    const normalizedPath = `${url.pathname || "/"}${url.search}`;
    return `${url.protocol}//${url.host}${normalizedPath}`;
  } catch {
    return targetHostname.toLowerCase();
  }
}

/**
 * Resolve the environment proxy URL (HTTP_PROXY / HTTPS_PROXY / ALL_PROXY)
 * for the given target URL. Returns null if no env proxy is configured or
 * the target matches NO_PROXY.
 */
function resolveEnvProxyUrl(targetUrl: string): string | null {
  // Honour NO_PROXY
  const noProxy = process.env.NO_PROXY || process.env.no_proxy;
  if (noProxy) {
    let hostname: string | undefined;
    try {
      hostname = new URL(targetUrl).hostname.toLowerCase();
    } catch {
      return null;
    }
    const patterns = noProxy
      .split(",")
      .map((p) => p.trim().toLowerCase())
      .filter(Boolean);
    const match = patterns.some((pattern) => {
      if (pattern === "*") return true;
      if (pattern.includes("*")) {
        const re = new RegExp(
          "^" +
            pattern
              .split("*")
              .map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
              .join(".*") +
            "$"
        );
        return re.test(hostname!);
      }
      return hostname === pattern || hostname!.endsWith(`.${pattern}`);
    });
    if (match) return null;
  }

  let protocol: string;
  try {
    protocol = new URL(targetUrl).protocol;
  } catch {
    return null;
  }

  const proxyUrl =
    protocol === "https:"
      ? process.env.HTTPS_PROXY ||
        process.env.https_proxy ||
        process.env.ALL_PROXY ||
        process.env.all_proxy
      : process.env.HTTP_PROXY ||
        process.env.http_proxy ||
        process.env.ALL_PROXY ||
        process.env.all_proxy;

  if (!proxyUrl) return null;
  try {
    return normalizeProxyUrl(proxyUrl, "environment proxy");
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Candidate collection
// ---------------------------------------------------------------------------

function extractRegistryProxyId(proxy: ProxyShape | null | undefined): string | null {
  if (!proxy) return null;
  const id = proxy.proxyId ?? proxy.id;
  return typeof id === "string" && id.trim().length > 0 ? id.trim() : null;
}

function normalizeCandidates(
  raw: Array<string | ProxyFallbackCandidate>
): ProxyFallbackCandidate[] {
  const byUrl = new Map<string, ProxyFallbackCandidate>();
  for (const entry of raw) {
    const url = typeof entry === "string" ? entry : entry?.url;
    if (!url || byUrl.has(url)) continue;
    const proxyId =
      typeof entry === "object" && typeof entry?.proxyId === "string" && entry.proxyId.trim()
        ? entry.proxyId.trim()
        : null;
    byUrl.set(url, { url, proxyId });
  }
  return Array.from(byUrl.values());
}

/**
 * Collect all available proxy candidates with registry identity preserved:
 * 1. Global proxy from registry (carries registry proxyId)
 * 2. All user-configured proxies from the proxy registry (carries registry proxyId)
 * 3. Top 5 1proxy marketplace proxies (proxyId: null)
 * 4. Environment proxy (HTTP_PROXY / HTTPS_PROXY / ALL_PROXY; proxyId: null)
 *
 * @param targetUrl Optional. When provided, the env proxy is resolved for this URL.
 * @returns Deduplicated array of candidate records preserving registry identity.
 */
export async function getProxyCandidateRecords(
  targetUrl?: string
): Promise<ProxyFallbackCandidate[]> {
  const candidates = new Map<string, ProxyFallbackCandidate>();
  const addCandidate = (url: string, proxyId: string | null) => {
    if (!url || candidates.has(url)) return;
    candidates.set(url, { url, proxyId });
  };

  // 1. Global proxy from registry
  try {
    const globalProxy = await resolveProxyForScopeFromRegistry("global");
    if (globalProxy?.proxy) {
      const shape = globalProxy.proxy as ProxyShape;
      addCandidate(proxyRecordToUrl(shape), extractRegistryProxyId(shape));
    }
  } catch {
    // Table may not exist yet
  }

  // 2. All user-configured proxies (include secrets for auth)
  try {
    const { items: allProxies } = await listProxies({ includeSecrets: true });
    for (const p of allProxies) {
      if (p.host && p.port) {
        const shape = p as unknown as ProxyShape;
        addCandidate(proxyRecordToUrl(shape), extractRegistryProxyId(shape));
      }
    }
  } catch {
    // Table may not exist yet
  }

  // 3. Top 5 1proxy marketplace proxies
  try {
    const oneproxyProxies = await listOneproxyProxies({ limit: 5 });
    for (const p of oneproxyProxies) {
      if (p.host && p.port) {
        addCandidate(proxyRecordToUrl(p as unknown as ProxyShape), null);
      }
    }
  } catch {
    // Table may not exist yet
  }

  // 4. Environment proxy (needs targetUrl to determine protocol)
  if (targetUrl) {
    try {
      const envProxy = resolveEnvProxyUrl(targetUrl);
      if (envProxy) addCandidate(envProxy, null);
    } catch {
      // Ignore env proxy errors
    }
  }

  return Array.from(candidates.values());
}

/**
 * Collect all available proxy candidate URLs from every source.
 *
 * @param targetUrl Optional. When provided, the env proxy is resolved for this URL.
 * @returns Deduplicated array of normalized proxy URLs.
 */
export async function getProxyCandidates(targetUrl?: string): Promise<string[]> {
  const records = await getProxyCandidateRecords(targetUrl);
  return records.map((c) => c.url);
}

// ---------------------------------------------------------------------------
// Proxy testing
// ---------------------------------------------------------------------------

/**
 * Test a single proxy against a target URL.
 * Makes a lightweight HEAD request through the proxy with a short timeout.
 *
 * @param proxyUrl  The proxy URL (e.g. "http://1.2.3.4:8080")
 * @param targetUrl The provider URL to test reachability to
 * @param timeoutMs Timeout in milliseconds (default 3000)
 * @returns Object with success status and latency in ms
 */
export async function testSingleProxy(
  proxyUrl: string,
  targetUrl: string,
  timeoutMs = 3000
): Promise<{ ok: boolean; latencyMs: number | null }> {
  const start = Date.now();

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);

    const dispatcher = createProxyDispatcher(proxyUrl);
    const probeRes = await undiciFetch(targetUrl, {
      method: "HEAD",
      signal: controller.signal,
      dispatcher,
      headers: {
        "User-Agent": "OmniRoute/1.0",
      },
    });
    // HEAD bodies are empty, but release the stream so the socket returns to the pool.
    void probeRes.body?.cancel().catch(() => {});

    clearTimeout(timeout);
    const latencyMs = Date.now() - start;

    // Any response (including 4xx) means the proxy can reach the target
    return { ok: true, latencyMs };
  } catch {
    return { ok: false, latencyMs: null };
  }
}

/**
 * Bulk test multiple proxies against a target URL.
 * Does NOT cache results (for manual API use).
 *
 * @param targetUrl The provider URL to test reachability to
 * @param proxyUrls Array of proxy URLs to test
 * @returns Array of results, one per proxy
 */
export async function testProxiesAgainstTarget(
  targetUrl: string,
  proxyUrls: string[]
): Promise<Array<{ proxyUrl: string; ok: boolean; latencyMs: number | null }>> {
  if (proxyUrls.length === 0) return [];

  const results = await Promise.allSettled(
    proxyUrls.map(async (proxyUrl) => {
      const result = await testSingleProxy(proxyUrl, targetUrl);
      return { proxyUrl, ...result };
    })
  );

  return results.map((r) =>
    r.status === "fulfilled" ? r.value : { proxyUrl: "unknown", ok: false, latencyMs: null }
  );
}

// ---------------------------------------------------------------------------
// Find working proxy (with caching)
// ---------------------------------------------------------------------------

// #9100: single-flight probe dedup. Under concurrent failures (e.g. 5 parallel
// chat requests all hitting a dead pinned proxy), every request would otherwise
// probe the whole proxy pool simultaneously — a thundering herd of TCP connects
// that throttles the very proxies it is trying to reach. Concurrent
// findWorkingProxy calls for the same cache key share ONE probe promise;
// mirrors the proxyHealthInflight pattern in src/lib/proxyHealth.ts.
const inflightProbes = new Map<string, Promise<ProxyFallbackCandidate | null>>();

/**
 * Find a working proxy candidate (including registry proxyId when sourced from
 * the proxy registry) for the given target hostname and URL.
 *
 * Collects all proxy candidates, tests them in parallel against the provider
 * URL, and returns the first one that responds. Results are cached per target
 * URL for 5 minutes to avoid repeated probing while keeping different
 * endpoints on a shared host independent.
 */
export async function findWorkingProxyCandidate(
  targetHostname: string,
  targetUrl: string
): Promise<ProxyFallbackCandidate | null> {
  if (!targetHostname) return null;
  const cacheKey = cacheKeyForTarget(targetHostname, targetUrl);

  // Check cache first
  const cached = PROXY_FALLBACK_CACHE.get(cacheKey);
  if (cached) {
    if (cached.expiresAt > Date.now()) {
      // Cached hit — return the candidate (or null if previously all failed)
      return cached.candidate;
    }
    // Expired entry — remove it and re-probe
    PROXY_FALLBACK_CACHE.delete(cacheKey);
  }

  // #9100: single-flight — if a probe for this cache key is already running,
  // share its promise instead of starting another (thundering-herd guard).
  const existingProbe = inflightProbes.get(cacheKey);
  if (existingProbe) {
    return existingProbe;
  }

  const probe = (async (): Promise<ProxyFallbackCandidate | null> => {
    // Collect candidates (preserving registry identity)
    const candidates = proxyFallbackTestHooks?.getProxyCandidates
      ? normalizeCandidates(await proxyFallbackTestHooks.getProxyCandidates(targetUrl))
      : await getProxyCandidateRecords(targetUrl);
    if (candidates.length === 0) {
      return null;
    }

    // Test all in parallel, return first that works
    const results = await Promise.allSettled(
      candidates.map(async (candidate) => {
        const { ok } = await (proxyFallbackTestHooks?.testSingleProxy ?? testSingleProxy)(
          candidate.url,
          targetUrl
        );
        return { candidate, ok };
      })
    );

    const working = results.find((r) => r.status === "fulfilled" && r.value.ok);

    if (working && working.status === "fulfilled") {
      const candidate = working.value.candidate;
      // Cache the working proxy candidate with its registry identity
      PROXY_FALLBACK_CACHE.set(cacheKey, {
        candidate,
        expiresAt: Date.now() + CACHE_TTL_MS,
      });
      return candidate;
    }

    // All failed — cache the negative result to avoid re-probing too often
    PROXY_FALLBACK_CACHE.set(cacheKey, {
      candidate: null,
      expiresAt: Date.now() + CACHE_TTL_MS,
    });

    return null;
  })();

  inflightProbes.set(cacheKey, probe);
  try {
    return await probe;
  } finally {
    // Only the owning caller removes the entry — a later caller that picked up
    // the shared promise must not delete it out from under the first caller.
    if (inflightProbes.get(cacheKey) === probe) {
      inflightProbes.delete(cacheKey);
    }
  }
}

/**
 * Find a working proxy URL for the given target hostname and URL.
 *
 * @param targetHostname The provider hostname (used as cache key)
 * @param targetUrl      The full provider URL to test against
 * @returns A working proxy URL, or null if none found
 */
export async function findWorkingProxy(
  targetHostname: string,
  targetUrl: string
): Promise<string | null> {
  const candidate = await findWorkingProxyCandidate(targetHostname, targetUrl);
  return candidate?.url ?? null;
}

// ---------------------------------------------------------------------------
// Auto-selection fallback (used by resolveProxyForConnection as step 11)
// ---------------------------------------------------------------------------

/**
 * Try to auto-select a working proxy as a last-resort fallback when no
 * explicit proxy was configured. This wraps getProxyCandidateRecords() and
 * findWorkingProxyCandidate() into a single call that returns a result compatible
 * with resolveProxyForConnection()'s return type, preserving registry proxyId
 * when the winning candidate came from the proxy registry.
 *
 * @param _connectionId  Optional connection ID (reserved for future use).
 * @returns A proxy resolution result with level "autoSelect", or null.
 */
export async function selectWorkingProxyFallback(_connectionId?: string): Promise<{
  proxy: {
    proxyId?: string;
    type: string;
    host: string;
    port: number;
    username: string;
    password: string;
  } | null;
  level: string;
  levelId: string | null;
  source: string;
} | null> {
  // #3332: auto-selection is opt-in. Without this gate, any single proxy in the
  // registry silently becomes a global fallback for ALL connections (ignoring
  // assignments / per-connection proxy_enabled). Default OFF — only run when the
  // operator explicitly enables PROXY_AUTO_SELECT_ENABLED.
  if (!isFeatureFlagEnabled("PROXY_AUTO_SELECT_ENABLED")) return null;

  // Use a well-known AI API endpoint as the test target. If a proxy can
  // reach this, it is likely suitable for routing AI traffic.
  const targetUrl = "https://api.openai.com/v1/models";
  const targetHostname = "api.openai.com";

  const working = await findWorkingProxyCandidate(targetHostname, targetUrl);
  if (!working) return null;

  try {
    const url = new URL(working.url);
    return {
      proxy: {
        ...(working.proxyId ? { proxyId: working.proxyId } : {}),
        type: url.protocol.replace(":", "") || "http",
        host: url.hostname,
        port: parseInt(url.port, 10) || (url.protocol === "https:" ? 443 : 80),
        username: url.username ? decodeURIComponent(url.username) : "",
        password: url.password ? decodeURIComponent(url.password) : "",
      },
      level: "autoSelect",
      levelId: null,
      source: "automatic",
    };
  } catch {
    return null;
  }
}
