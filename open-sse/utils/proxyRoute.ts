import { isRelayType, normalizeProxyUrl, proxyConfigToUrl } from "./proxyDispatcher.ts";

/**
 * Effective outbound route resolution, shared by `proxyFetch.ts` (which dispatches the request)
 * and `safeOutboundFetch.ts` (which must know the route BEFORE dispatch to decide whether a
 * `public-only` host may be resolved locally). Keeping one implementation means the guard can
 * never reason about a different route than the one the request actually takes.
 */

export type DirectRouteSource =
  "bypass" | "local-address" | "no-proxy" | "context-empty" | "direct-context" | "direct";

export type EffectiveOutboundRoute =
  | { kind: "direct"; source: DirectRouteSource; proxyUrl: null }
  | {
      kind: "relay";
      source: "context";
      relayType: string;
      proxyUrl: string;
      proxyConfig: unknown;
    }
  | {
      kind: "proxy";
      source: "context" | "env";
      proxyUrl: string;
      protocol: string;
      proxyConfig?: unknown;
    };

export interface ResolveEffectiveOutboundRouteOptions {
  /** Explicit per-request proxy config; overrides the ambient context and env proxies. */
  proxyConfig?: unknown;
  /** Caller bypasses the proxy patch entirely: always direct. */
  bypassProxyPatch?: boolean;
  /** The ambient `runWithProxyContext` store value. */
  ambientProxy?: unknown;
  /** The sentinel `runWithDirectFetchContext` stores as the ambient value. */
  directSentinel?: symbol;
}

export function noProxyMatch(targetUrl: string): boolean {
  const noProxy = process.env.NO_PROXY || process.env.no_proxy;
  if (!noProxy) return false;

  let target: URL;
  try {
    target = new URL(targetUrl);
  } catch {
    return false;
  }

  const hostname = target.hostname.toLowerCase();
  const port = target.port || (target.protocol === "https:" ? "443" : "80");
  const patterns = noProxy
    .split(",")
    .map((p) => p.trim().toLowerCase())
    .filter(Boolean);

  return patterns.some((pattern) => {
    if (pattern === "*") return true;

    const [patternHost, patternPort] = pattern.split(":");
    if (patternPort && patternPort !== port) return false;

    if (!patternHost) return false;

    // Support wildcard matching (e.g. 192.168.* or *.local).
    // Uses a linear glob scan instead of dynamic RegExp to avoid ReDoS.
    if (patternHost.includes("*")) {
      const parts = patternHost.split("*");
      let pos = 0;
      let ok = hostname.startsWith(parts[0]);
      if (ok) {
        pos = parts[0].length;
        for (let i = 1; i < parts.length && ok; i++) {
          const seg = parts[i];
          if (i === parts.length - 1) {
            ok = seg === "" || (hostname.endsWith(seg) && hostname.length - seg.length >= pos);
          } else {
            const idx = seg ? hostname.indexOf(seg, pos) : pos;
            if (idx === -1) {
              ok = false;
            } else {
              pos = idx + seg.length;
            }
          }
        }
      }
      if (ok) return true;
    }

    if (patternHost.startsWith(".")) {
      return hostname.endsWith(patternHost) || hostname === patternHost.slice(1);
    }
    return hostname === patternHost || hostname.endsWith(`.${patternHost}`);
  });
}

export function isLocalAddress(hostname: string): boolean {
  const host = hostname
    .replace(/^\[/, "")
    .replace(/\]$/, "")
    .replace(/^::ffff:/i, "");
  if (host === "localhost" || host === "0.0.0.0" || host === "127.0.0.1" || host === "::1") {
    return true;
  }
  if (host.endsWith(".local") || host.endsWith(".lan") || host.endsWith(".internal")) return true;
  // RFC1918 + loopback + link-local (169.254, incl. cloud metadata 169.254.169.254)
  // + CGNAT (100.64/10). 127/8 covers all loopback, not just 127.0.0.1.
  if (host.startsWith("192.168.")) return true;
  if (host.startsWith("10.")) return true;
  if (host.startsWith("127.")) return true;
  if (host.startsWith("169.254.")) return true;
  if (/^172\.(1[6-9]|2\d|3[0-1])\./.test(host)) return true;
  if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(host)) return true;
  // IPv6 ULA (fc00::/7 → fc/fd prefix) and link-local (fe80::/10)
  if (/^f[cd][0-9a-f]*:/i.test(host) || host.startsWith("fe80:")) return true;
  return false;
}

export function resolveEnvProxyUrl(targetUrl: string): string | null {
  if (noProxyMatch(targetUrl)) return null;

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
  return normalizeProxyUrl(proxyUrl, "environment proxy");
}

/** Route for a configured (explicit or ambient) proxy value; proxyConfigToUrl errors propagate. */
function routeForProxyConfig(targetUrl: string, proxyConfig: unknown): EffectiveOutboundRoute {
  // #9551: NO_PROXY must bypass context proxies too.
  if (noProxyMatch(targetUrl)) return { kind: "direct", source: "no-proxy", proxyUrl: null };

  // A hostless config (`{}`, `{ type: "vercel" }`) has no URL and `proxyFetch.ts` sends the
  // request direct, so it must resolve as direct here too — even for a relay type.
  const proxyUrl = proxyConfigToUrl(proxyConfig);
  if (!proxyUrl) return { kind: "direct", source: "context-empty", proxyUrl: null };

  if (typeof proxyConfig === "object" && proxyConfig !== null) {
    const relayType = (proxyConfig as { type?: unknown }).type;
    if (typeof relayType === "string" && isRelayType(relayType)) {
      return { kind: "relay", source: "context", relayType, proxyUrl, proxyConfig };
    }
  }

  return {
    kind: "proxy",
    source: "context",
    proxyUrl,
    protocol: new URL(proxyUrl).protocol,
    proxyConfig,
  };
}

/**
 * Resolve the route a request to `targetUrl` takes. Precedence (mirrors `proxyFetch.ts`):
 * bypass → local address → explicit proxyConfig → ambient direct sentinel → ambient proxy →
 * environment proxy → direct.
 */
export function resolveEffectiveOutboundRoute(
  targetUrl: string,
  options: ResolveEffectiveOutboundRouteOptions = {}
): EffectiveOutboundRoute {
  if (options.bypassProxyPatch === true) {
    return { kind: "direct", source: "bypass", proxyUrl: null };
  }

  let target: URL | null = null;
  try {
    target = new URL(targetUrl);
  } catch {
    target = null;
  }

  // Always bypass the proxy for local/LAN addresses.
  if (target && isLocalAddress(target.hostname.toLowerCase())) {
    return { kind: "direct", source: "local-address", proxyUrl: null };
  }

  if (options.proxyConfig) return routeForProxyConfig(targetUrl, options.proxyConfig);

  const ambient = options.ambientProxy;
  if (ambient !== undefined && ambient !== null && ambient === options.directSentinel) {
    return { kind: "direct", source: "direct-context", proxyUrl: null };
  }
  if (ambient) return routeForProxyConfig(targetUrl, ambient);

  const envProxyUrl = resolveEnvProxyUrl(targetUrl);
  if (envProxyUrl) {
    return {
      kind: "proxy",
      source: "env",
      proxyUrl: envProxyUrl,
      protocol: new URL(envProxyUrl).protocol,
    };
  }

  return { kind: "direct", source: "direct", proxyUrl: null };
}
