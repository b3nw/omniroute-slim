/**
 * Native Gemini Decision 1 transport (#20079). The wire protocol differs from Gemini
 * generateContent, OpenAI chat and TypeSafe System One. Keep it isolated.
 *
 * `POST https://generativelanguage.googleapis.com/v1beta/decisions` with `x-goog-api-key`
 * (never `Authorization: Bearer`), redirects refused, the answer capped at 2 MiB. Production
 * leaves through the guarded decision transport (safeOutboundFetch); tests inject `fetchImpl`
 * or a `DecisionTransport` instead of patching `globalThis.fetch`, which safeOutboundFetch
 * bypasses.
 */
import { GEMINI_DECISION_MODEL_ID } from "../config/decisionsProviders.ts";
import {
  defaultDecisionTransport,
  readBoundedJson,
  type DecisionTransport,
} from "../services/decision/transport.ts";

export const GOOGLE_DECISIONS_URL = "https://generativelanguage.googleapis.com/v1beta/decisions";
export const GOOGLE_DECISIONS_MODEL = GEMINI_DECISION_MODEL_ID;
export const GOOGLE_DECISIONS_TIMEOUT_MS = 20_000;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MIN_TIMEOUT_MS = 100;
const MAX_TIMEOUT_MS = 60_000;

export type GeminiDecisionPayload = {
  model: string;
  input: unknown;
  questions: Record<string, unknown>;
};

export interface GeminiDecisionTransportResult {
  status: number;
  body: Record<string, unknown> | null;
  headers: Headers;
  latencyMs: number;
  /** True for a timeout; not a provider rate limit or a model-scoped error. */
  timedOut: boolean;
  transportError: string | null;
  /** False when nothing was sent upstream (pre-send abort): reserved quota is released. */
  dispatched: boolean;
}

export interface GeminiDecisionExecuteOptions {
  /** Test seam (fetch-shaped). */
  fetchImpl?: typeof fetch;
  /** Test seam (decision-transport-shaped); production uses the guarded transport. */
  transport?: DecisionTransport;
  signal?: AbortSignal;
  timeoutMs?: number;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function nonNegativeCount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

export function geminiDecisionErrorText(body: Record<string, unknown> | null): string | null {
  const message = asRecord(body?.error)?.message;
  return typeof message === "string" ? message : null;
}

export function geminiDecisionInputTokens(body: Record<string, unknown> | null): number {
  return nonNegativeCount(asRecord(body?.usage)?.total_input_tokens);
}

export function geminiDecisionOutputTokens(body: Record<string, unknown> | null): number {
  return nonNegativeCount(asRecord(body?.usage)?.total_output_tokens);
}

function transportFailure(
  status: number,
  error: string,
  started: number,
  extra: { timedOut?: boolean; dispatched?: boolean } = {}
): GeminiDecisionTransportResult {
  return {
    status,
    body: null,
    headers: new Headers(),
    latencyMs: Date.now() - started,
    timedOut: extra.timedOut ?? false,
    transportError: error,
    dispatched: extra.dispatched ?? true,
  };
}

const OVERSIZED = "Upstream Decisions response exceeded size limit";

/** Rejects once `signal` aborts, even when the body stream itself ignores the abort. */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

/**
 * Bounded body read: `undefined` = oversized, `null` = not JSON. An abort (timeout or caller
 * cancellation) after the headers is rethrown so `caughtFailure` answers 504 / 499, never a
 * retryable 502 "bad body".
 */
async function readGoogleBody(response: Response, signal: AbortSignal): Promise<unknown> {
  const read = readBoundedJson(response, MAX_RESPONSE_BYTES);
  try {
    return await untilAborted(read, signal);
  } catch (error) {
    if (signal.aborted) {
      void read.catch(() => {});
      throw error;
    }
    return error instanceof Error && error.message === "oversized" ? undefined : null;
  }
}

function upstreamResult(
  response: Response,
  body: Record<string, unknown> | null,
  started: number
): GeminiDecisionTransportResult {
  return {
    status: response.status,
    body,
    headers: response.headers,
    latencyMs: Date.now() - started,
    timedOut: false,
    // A non-JSON error body keeps its upstream status (a 429 stays a 429).
    transportError: body ? null : `Google Decisions returned HTTP ${response.status}`,
    dispatched: true,
  };
}

async function parseGoogleResponse(
  response: Response,
  started: number,
  signal: AbortSignal
): Promise<GeminiDecisionTransportResult> {
  if (Number(response.headers.get("content-length") || "0") > MAX_RESPONSE_BYTES) {
    await response.body?.cancel().catch(() => {});
    return transportFailure(502, OVERSIZED, started);
  }
  const body = await readGoogleBody(response, signal);
  if (body === undefined) return transportFailure(502, OVERSIZED, started);
  const record = asRecord(body);
  if (!response.ok) return upstreamResult(response, record, started);
  if (!record) return transportFailure(502, "Invalid upstream Decisions JSON response", started);
  if (asRecord(record.answers) === null) {
    return transportFailure(502, "Upstream Decisions response lacks answers", started);
  }
  return upstreamResult(response, record, started);
}

function caughtFailure(
  error: unknown,
  signal: AbortSignal | undefined,
  timedOut: boolean,
  started: number
): GeminiDecisionTransportResult {
  if (signal?.aborted) return transportFailure(499, "Client request cancelled", started);
  const timeout = timedOut || (error as { code?: unknown } | null)?.code === "TIMEOUT";
  return timeout
    ? transportFailure(504, "Google Decisions request timed out", started, { timedOut: true })
    : transportFailure(502, "Google Decisions network error", started);
}

function sendToGoogle(
  payload: GeminiDecisionPayload,
  apiKey: string,
  options: GeminiDecisionExecuteOptions,
  context: { signal: AbortSignal; timeoutMs: number }
): Promise<Response> {
  const init = {
    method: "POST" as const,
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      "x-goog-api-key": apiKey,
    },
    // The gateway prefix (`gemini/`) is never sent: Google only knows `gemini-decision-1`.
    body: JSON.stringify({
      model: GOOGLE_DECISIONS_MODEL,
      input: payload.input,
      questions: payload.questions,
    }),
    signal: context.signal,
    redirect: "error" as const,
  };
  if (options.fetchImpl) return options.fetchImpl(GOOGLE_DECISIONS_URL, init);
  const transport = options.transport ?? defaultDecisionTransport;
  return transport(GOOGLE_DECISIONS_URL, { ...init, timeoutMs: context.timeoutMs });
}

export async function executeGeminiDecision(
  payload: GeminiDecisionPayload,
  apiKey: string,
  options: GeminiDecisionExecuteOptions = {}
): Promise<GeminiDecisionTransportResult> {
  const started = Date.now();
  if (options.signal?.aborted) {
    return transportFailure(499, "Client request cancelled", started, { dispatched: false });
  }
  const controller = new AbortController();
  const requested = options.timeoutMs ?? GOOGLE_DECISIONS_TIMEOUT_MS;
  const timeoutMs = Math.max(MIN_TIMEOUT_MS, Math.min(requested, MAX_TIMEOUT_MS));
  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const onAbort = () => controller.abort();
  options.signal?.addEventListener("abort", onAbort, { once: true });

  try {
    const response = await sendToGoogle(payload, apiKey, options, {
      signal: controller.signal,
      timeoutMs,
    });
    return await parseGoogleResponse(response, started, controller.signal);
  } catch (error) {
    return caughtFailure(error, options.signal, timedOut, started);
  } finally {
    clearTimeout(timeout);
    options.signal?.removeEventListener("abort", onAbort);
  }
}
