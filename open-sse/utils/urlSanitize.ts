/**
 * Strip trailing slash characters from a string without using a regex
 * quantifier on uncontrolled input (avoids CodeQL `js/polynomial-redos`).
 *
 * Equivalent to `value.replace(/\/+$/, "")` but runs in O(n) guaranteed
 * time with no backtracking risk.
 */
export function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 0x2f /* '/' */) {
    end--;
  }
  return end === value.length ? value : value.slice(0, end);
}

/**
 * Normalize a base URL by trimming whitespace and stripping trailing slashes.
 * Handles non-string inputs gracefully (returns empty string).
 * Single source of truth — replaces per-file inline copies in config/*.ts.
 */
export function normalizeBaseUrl(value: string | null | undefined): string {
  const str = typeof value === "string" ? value : "";
  return stripTrailingSlashes(str.trim());
}

// Anchored alternations with no nested quantifiers: linear on operator-supplied URLs.
const EMBEDDINGS_URL_SUFFIX = /\/embeddings$/i;
const KNOWN_EMBEDDINGS_API_SUFFIX = /\/(?:v1\/(?:chat\/completions|embeddings)|api\/chat|v1)$/i;
const BARE_ORIGIN = /^[a-z][a-z0-9+.-]*:\/\/[^/]+$/i;

/**
 * Upstream `/embeddings` URL for an OpenAI-compatible local server base URL
 * (Ollama, LM Studio, synced self-hosted hosts). An `/embeddings` URL is kept; a
 * known API suffix (`/v1/chat/completions`, `/api/chat`, `/v1`) collapses to
 * `<root>/v1/embeddings`; a bare origin gets `/v1/embeddings`; any other path (a
 * reverse-proxy prefix such as `https://host/openai`) is preserved + `/embeddings`.
 * Suffixes match the path only, so a single-label host (`http://embeddings`,
 * `http://v1`) is a bare origin. Returns "" for a blank base URL.
 */
export function resolveEmbeddingsUpstreamUrl(rawBaseUrl: string): string {
  const normalized = normalizeBaseUrl(rawBaseUrl);
  if (!normalized) return "";
  if (BARE_ORIGIN.test(normalized)) return `${normalized}/v1/embeddings`;
  const schemeEnd = normalized.indexOf("://");
  const pathStart = schemeEnd >= 0 ? normalized.indexOf("/", schemeEnd + 3) : 0;
  if (pathStart < 0) return `${normalized}/v1/embeddings`;
  const origin = normalized.slice(0, pathStart);
  const pathname = normalized.slice(pathStart);
  if (EMBEDDINGS_URL_SUFFIX.test(pathname)) return normalized;
  if (KNOWN_EMBEDDINGS_API_SUFFIX.test(pathname)) {
    return `${origin}${pathname.replace(KNOWN_EMBEDDINGS_API_SUFFIX, "")}/v1/embeddings`;
  }
  return `${normalized}/embeddings`;
}
