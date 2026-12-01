/**
 * Shared audio/speech HTTP response helpers.
 *
 * Extracted from `open-sse/handlers/audioSpeech.ts` so that both the handler
 * and any provider-specific adapter modules extracted alongside it (e.g.
 * `open-sse/executors/awsPollyTts.ts`) can share the same response-shaping
 * logic without importing from the (frozen, file-size-ratcheted) handler
 * itself — which would create a circular import.
 */
import { CORS_HEADERS } from "./cors.ts";
import { errorResponse, sanitizeErrorMessage } from "./error.ts";

/**
 * Pull a human-readable error message out of a parsed upstream JSON error body.
 */
function extractUpstreamErrorMessage(parsed) {
  const detail = parsed?.detail;
  const candidates = [
    parsed?.err_msg,
    parsed?.error?.message,
    typeof parsed?.error === "string" ? parsed.error : null,
    parsed?.message,
    typeof detail === "string" ? detail : detail?.message,
  ];

  const raw = candidates.find(Boolean);
  return raw ? String(raw) : null;
}

/**
 * Return a CORS error response from an upstream fetch failure.
 *
 * Only a JSON body's own message is reused (sanitized); an opaque body
 * (HTML/plaintext) must not be echoed, not even as sanitized fragments.
 */
export function upstreamErrorResponse(res: Response, errText: string): Response {
  const status = res.status;
  const fallbackMessage = `Upstream error (${status})`;
  let upstreamMessage: string | null = null;
  try {
    const parsed = JSON.parse(errText);
    if (parsed !== null && typeof parsed === "object") {
      upstreamMessage = extractUpstreamErrorMessage(parsed);
    }
  } catch {
    upstreamMessage = null;
  }

  const safeMessage = upstreamMessage ? sanitizeErrorMessage(upstreamMessage) : "";
  const response = errorResponse(status, safeMessage || fallbackMessage);
  // errorResponse() emits no CORS; these audio routes only set CORS on OPTIONS.
  for (const [key, value] of Object.entries(CORS_HEADERS)) {
    response.headers.set(key, value);
  }
  return response;
}

/**
 * Return a CORS audio stream response.
 */
export function audioStreamResponse(res: Response, defaultContentType = "audio/mpeg"): Response {
  const contentType = res.headers.get("content-type") || defaultContentType;
  return new Response(res.body, {
    status: 200,
    headers: {
      ...CORS_HEADERS,
      "Content-Type": contentType,
      "Transfer-Encoding": "chunked",
    },
  });
}
