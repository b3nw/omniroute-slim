import { FORMATS } from "../translator/formats.ts";
import { buildErrorBody } from "./error.ts";
import { classifyProviderSafetyError } from "./providerSafety.ts";

/**
 * Upstream stream-failure normalization + client-format error framing.
 *
 * Extracted from stream.ts (file-size gate, #9314) — pure functions operating only
 * on plain payload objects, no dependency on the SSE stream/controller state.
 */

type JsonRecord = Record<string, unknown>;

export type StreamFailurePayload = {
  status: number;
  message: string;
  code?: string;
  type?: string;
};

function asRecord(value: unknown): JsonRecord {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonRecord) : {};
}

function toStreamFailureStatus(value: unknown): number | null {
  if (typeof value === "number" && Number.isInteger(value) && value >= 400 && value <= 599) {
    return value;
  }
  if (typeof value === "string" && /^\d{3}$/.test(value.trim())) {
    const parsed = Number(value.trim());
    return parsed >= 400 && parsed <= 599 ? parsed : null;
  }
  return null;
}

function looksLikeStreamRateLimit(code: string, type: string, message: string): boolean {
  const haystack = `${code} ${type} ${message}`.toLowerCase();
  return (
    haystack.includes("usage_limit_reached") ||
    haystack.includes("rate_limit") ||
    haystack.includes("rate limit") ||
    haystack.includes("quota") ||
    haystack.includes("too many requests") ||
    haystack.includes("limit reached") ||
    haystack.includes("limit has been reached")
  );
}

export function normalizeStreamFailurePayload(payload: unknown): StreamFailurePayload | null {
  const record = payload && typeof payload === "object" ? (payload as JsonRecord) : {};
  const response = asRecord(record.response);
  const error = Object.keys(asRecord(response.error)).length
    ? asRecord(response.error)
    : Object.keys(asRecord(record.error)).length
      ? asRecord(record.error)
      : record;
  // Keep the raw code until safety classification runs: a code-less legacy safety stop
  // must classify as provider_safety_rejection, not the generic upstream_error default.
  const rawCode = typeof error.code === "string" ? error.code : undefined;
  const code = rawCode ?? "upstream_error";
  const type = typeof error.type === "string" ? error.type : undefined;
  const message =
    typeof error.message === "string" && error.message.trim()
      ? error.message
      : typeof record.message === "string" && record.message.trim()
        ? record.message
        : "Upstream failure";
  // #14585: an in-stream error without an explicit status still carries its
  // class — request/input errors are 400s, auth 401, permission 403.
  // Slim hardening: OpenAI reports a dead key as type invalid_request_error with
  // code invalid_api_key — that is an auth failure (401), not a request error.
  const requestScopedInputFailure =
    ((type === "invalid_request_error" || code === "invalid_request_error") &&
      code !== "invalid_api_key" &&
      code !== "insufficient_quota") ||
    type === "context_length_exceeded" ||
    code === "context_length_exceeded" ||
    type === "context_window_exceeded" ||
    code === "context_window_exceeded";
  const explicitStatus =
    toStreamFailureStatus(error.status_code) ??
    toStreamFailureStatus(error.status) ??
    toStreamFailureStatus(response.status_code) ??
    toStreamFailureStatus(response.status) ??
    toStreamFailureStatus(record.status_code) ??
    toStreamFailureStatus(record.status);
  // #17049: an explicit provider safety stop keeps its code and is request-scoped (400/403).
  // classifyProviderSafetyError returns null unless PROVIDER_SAFETY_STOPS_TERMINAL is on.
  const safety = classifyProviderSafetyError({
    status: explicitStatus,
    code: rawCode,
    type,
    message,
  });
  const status =
    explicitStatus ??
    safety?.status ??
    (requestScopedInputFailure
      ? 400
      : type === "authentication_error" || code === "invalid_api_key"
        ? 401
        : type === "permission_error" || code === "permission_denied"
          ? 403
          : looksLikeStreamRateLimit(code, type || "", message)
            ? 429
            : 502);

  return {
    status,
    message,
    code: safety?.code ?? code,
    ...(safety ? { type: "invalid_request_error" } : type ? { type } : {}),
  };
}

// Anthropic's documented error types. Claude clients treat an unknown type (for example the
// OpenAI-only `server_error`) like a bad request and fail the turn instead of retrying (9router #5185).
const ANTHROPIC_ERROR_TYPES = new Set([
  "invalid_request_error",
  "authentication_error",
  "billing_error",
  "permission_error",
  "not_found_error",
  "request_too_large",
  "rate_limit_error",
  "api_error",
  "overloaded_error",
]);

/** Map a stream failure onto Anthropic's error-type vocabulary (status table per the API docs). */
function toAnthropicErrorType(type: unknown, status: number): string {
  if (typeof type === "string" && ANTHROPIC_ERROR_TYPES.has(type)) return type;
  if (status === 400) return "invalid_request_error";
  if (status === 401) return "authentication_error";
  if (status === 402) return "billing_error";
  if (status === 403) return "permission_error";
  if (status === 404) return "not_found_error";
  if (status === 413) return "request_too_large";
  if (status === 429) return "rate_limit_error";
  if (status === 529) return "overloaded_error";
  if (status >= 400 && status < 500) return "invalid_request_error";
  return "api_error";
}

export function formatTranslatedStreamError(payload: unknown, sourceFormat?: string): string {
  const failure = normalizeStreamFailurePayload(payload) ?? {
    status: 502,
    message: "Upstream stream error",
    code: "stream_error",
    type: "server_error",
  };
  const errorBody = buildErrorBody(failure.status, failure.message, undefined, {
    type: failure.type ?? "server_error",
    code: failure.code ?? "stream_error",
  });

  if (sourceFormat === FORMATS.OPENAI_RESPONSES) {
    const failed = {
      type: "response.failed",
      response: {
        id: `resp_error_${Date.now()}`,
        object: "response",
        created_at: Math.floor(Date.now() / 1000),
        status: "failed",
        background: false,
        error: errorBody.error,
        output: [],
      },
      sequence_number: 0,
    };
    return `event: response.failed\ndata: ${JSON.stringify(failed)}\n\n`;
  }

  if (sourceFormat === FORMATS.CLAUDE) {
    const error = { ...errorBody.error, type: toAnthropicErrorType(failure.type, failure.status) };
    return `event: error\ndata: ${JSON.stringify({ type: "error", error })}\n\n`;
  }

  return `data: ${JSON.stringify(errorBody)}\n\ndata: [DONE]\n\n`;
}
