/**
 * TypeSafe System One client — typed evaluation against api.typesafe.ai (#15278).
 *
 * Used to validate `typesafe` API keys and by any in-process caller that needs to ask
 * Jev which option fits. Not a chat executor: System One answers noul / choice / score
 * questions and returns calibrated probabilities.
 *
 * Docs: https://docs.typesafe.ai/api
 */

import { sanitizeErrorMessage } from "../../utils/error.ts";
import { clampDecisionTimeout, MAX_DECISION_TIMEOUT_MS } from "../decision/config.ts";
import {
  postDecisionJson,
  type DecisionPostFailure,
  type DecisionTransport,
} from "../decision/transport.ts";

export const TYPESAFE_PROVIDER_ID = "typesafe";
export const TYPESAFE_SYSTEM_ONE_BASE_URL = "https://api.typesafe.ai";
export const TYPESAFE_SYSTEM_ONE_PATH = "/v1/systemone";
export const TYPESAFE_DEFAULT_MODEL = "jev-latest";

/** Hard ceiling so a hung TypeSafe call cannot stall a caller (the decision transport cap). */
export const TYPESAFE_SYSTEM_ONE_TIMEOUT_MS = MAX_DECISION_TIMEOUT_MS;
/** TypeSafe choice questions accept at most 255 options. */
export const TYPESAFE_MAX_CHOICE_OPTIONS = 255;
/** Cap on `state` so a long transcript cannot be forwarded wholesale. */
export const TYPESAFE_MAX_STATE_CHARS = 8_000;

type FetchLike = typeof fetch;

export type SystemOneChoiceCriteria = Readonly<Record<string, string | null>>;

export type SystemOneChoiceSuccess = {
  ok: true;
  choice: string;
  probabilities: Record<string, number>;
  confidence: number;
  model: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
};

export type SystemOneUnavailableReason =
  | "missing_api_key"
  | "empty_criteria"
  | "timeout"
  | "http_error"
  | "invalid_response"
  | "network_error";

export type SystemOneChoiceUnavailable = {
  ok: false;
  reason: SystemOneUnavailableReason;
  status: number | null;
  /** Sanitized, safe to log or put in a decision-trace detail field. */
  detail: string;
};

export type SystemOneChoiceResult = SystemOneChoiceSuccess | SystemOneChoiceUnavailable;

export type EvaluateSystemOneChoiceOptions = {
  apiKey: string | null | undefined;
  state: string;
  criteria: SystemOneChoiceCriteria;
  /** Defaults to a routing-oriented instruction. */
  instructions?: string;
  model?: string;
  timeoutMs?: number;
  /** Test seam. Production leaves through the guarded decision transport (safeOutboundFetch). */
  fetchImpl?: FetchLike;
  baseUrl?: string;
  /** Aborted when the caller cancels; combined with the timeout. */
  signal?: AbortSignal | null;
};

const DEFAULT_INSTRUCTIONS =
  "Which of these configured models is the most appropriate for this request?";

function unavailable(
  reason: SystemOneUnavailableReason,
  detail: string,
  status: number | null = null
): SystemOneChoiceUnavailable {
  return {
    ok: false,
    reason,
    status,
    detail: sanitizeErrorMessage(detail) || reason,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function toFiniteNumber(value: unknown): number | null {
  const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  return Number.isFinite(n) ? n : null;
}

function parseProbabilities(value: unknown): Record<string, number> | null {
  if (!isRecord(value)) return null;
  const out: Record<string, number> = {};
  for (const [key, raw] of Object.entries(value)) {
    const n = toFiniteNumber(raw);
    if (n === null || n < 0) return null;
    out[key] = n;
  }
  return out;
}

function parseRouteAnswer(body: Record<string, unknown>): Record<string, unknown> | string {
  const answers = body.answers;
  if (!isRecord(answers)) return "System One response missing answers";
  const route = answers.route;
  if (!isRecord(route)) return "System One response missing answers.route";
  if (route.type !== "choice") {
    return `System One answers.route.type was ${String(route.type)}, expected choice`;
  }
  return route;
}

/**
 * Parse a System One response body into a choice result. Pure — no I/O.
 * Exported for unit tests.
 */
export function parseSystemOneChoiceResponse(body: unknown): SystemOneChoiceResult {
  if (!isRecord(body)) {
    return unavailable("invalid_response", "System One response was not a JSON object");
  }
  const route = parseRouteAnswer(body);
  if (typeof route === "string") return unavailable("invalid_response", route);

  const choice = typeof route.choice === "string" ? route.choice.trim() : "";
  if (!choice) {
    return unavailable("invalid_response", "System One choice answer had an empty choice");
  }
  const probabilities = parseProbabilities(route.probabilities);
  if (!probabilities) {
    return unavailable("invalid_response", "System One choice answer missing probabilities");
  }
  const confidence = toFiniteNumber(route.confidence);
  if (confidence === null || confidence < 0 || confidence > 1) {
    return unavailable("invalid_response", "System One choice answer missing confidence");
  }

  const usage = isRecord(body.usage) ? body.usage : null;
  return {
    ok: true,
    choice,
    probabilities,
    confidence,
    model: typeof body.model === "string" ? body.model : null,
    inputTokens: usage ? toFiniteNumber(usage.input_tokens) : null,
    outputTokens: usage ? toFiniteNumber(usage.output_tokens) : null,
  };
}

function normalizeCriteria(criteria: SystemOneChoiceCriteria | undefined): {
  criteria: Record<string, string | null>;
  failure: SystemOneChoiceUnavailable | null;
} {
  const entries = Object.entries(criteria || {}).filter(([key]) => key.trim().length > 0);
  const out: Record<string, string | null> = {};
  if (entries.length === 0) {
    const detail = "System One choice requires at least one criterion";
    return { criteria: out, failure: unavailable("empty_criteria", detail) };
  }
  if (entries.length > TYPESAFE_MAX_CHOICE_OPTIONS) {
    const detail = `System One choice accepts at most ${TYPESAFE_MAX_CHOICE_OPTIONS} options`;
    return { criteria: out, failure: unavailable("invalid_response", detail) };
  }
  for (const [key, value] of entries) {
    out[key.trim()] = typeof value === "string" ? value : value == null ? null : String(value);
  }
  return { criteria: out, failure: null };
}

function nonBlankOr(value: unknown, fallback: string): string {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : fallback;
}

/** Test `fetchImpl` gets the same init the guarded production transport would receive. */
function transportFromFetch(fetchImpl: FetchLike | undefined): DecisionTransport | undefined {
  if (!fetchImpl) return undefined;
  return (url, init) =>
    fetchImpl(url, {
      method: init.method,
      headers: init.headers,
      body: init.body,
      signal: init.signal,
      redirect: init.redirect,
    });
}

function failureResult(
  failure: DecisionPostFailure,
  timeoutMs: number
): SystemOneChoiceUnavailable {
  // Status only. Upstream bodies can echo the state or the key.
  if (failure.reason === "http_error") {
    const status = failure.status ?? null;
    return unavailable("http_error", `System One returned HTTP ${status}`, status);
  }
  if (failure.reason === "timeout") {
    return unavailable("timeout", `System One timed out after ${timeoutMs}ms`);
  }
  if (failure.reason === "invalid_response") {
    return unavailable("invalid_response", "System One response was not bounded JSON");
  }
  return unavailable("network_error", "System One request failed");
}

/**
 * Ask System One (Jev) to pick one option from `criteria`.
 *
 * Never throws. Missing key, timeout, HTTP errors, and malformed bodies all
 * return `{ ok: false, reason, ... }` so callers can fall open.
 */
export async function evaluateSystemOneChoice(
  options: EvaluateSystemOneChoiceOptions
): Promise<SystemOneChoiceResult> {
  const apiKey = typeof options.apiKey === "string" ? options.apiKey.trim() : "";
  if (!apiKey) return unavailable("missing_api_key", "No TypeSafe API key configured");

  const { criteria, failure } = normalizeCriteria(options.criteria);
  if (failure) return failure;

  const rawState = typeof options.state === "string" ? options.state : "";
  const timeoutMs = clampDecisionTimeout(options.timeoutMs ?? TYPESAFE_SYSTEM_ONE_TIMEOUT_MS);
  const baseUrl = (options.baseUrl || TYPESAFE_SYSTEM_ONE_BASE_URL).replace(/\/+$/, "");
  if (options.signal?.aborted) {
    return unavailable("timeout", "System One call aborted before it started");
  }

  // Hardened (#14239 pattern): redirects refused, body capped at 64 KB, no retries, the
  // provider outbound guard on the production path.
  const result = await postDecisionJson({
    url: `${baseUrl}${TYPESAFE_SYSTEM_ONE_PATH}`,
    headers: { Authorization: `Bearer ${apiKey}` },
    body: {
      model: nonBlankOr(options.model, TYPESAFE_DEFAULT_MODEL),
      state: rawState.slice(0, TYPESAFE_MAX_STATE_CHARS),
      questions: {
        route: {
          type: "choice",
          instructions: nonBlankOr(options.instructions, DEFAULT_INSTRUCTIONS),
          criteria,
        },
      },
    },
    timeoutMs,
    signal: options.signal,
    transport: transportFromFetch(options.fetchImpl),
  });

  if (result.ok) return parseSystemOneChoiceResponse(result.data);
  // `strict: false` does not narrow the `ok` union, so name the failure variant.
  return failureResult(result as DecisionPostFailure, timeoutMs);
}
