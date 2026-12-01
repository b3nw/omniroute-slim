/**
 * Gemini Decision 1 account selection, quota handling and response workflow (#20079).
 * The HTTP route performs request validation and caller-key scope admission.
 *
 * Google quota is project-scoped: after a 429 every sibling key of the same Google Cloud
 * project is skipped instead of burning the retry budget. Every selection stays inside the
 * caller API key's allowed connection ids. Slim's pre-dispatch quota tracker reserves the
 * RPM/RPD slot per attempt; a local refusal rotates to a sibling key without a cooldown.
 */
import { errorResponse, sanitizeErrorMessage } from "../utils/error.ts";
import {
  markTrustedGeminiPreDispatchResponse,
  type TrustedGeminiPreDispatchRejection,
} from "../services/geminiQuotaSelfHeal.ts";
import {
  executeGeminiDecision,
  geminiDecisionErrorText,
  geminiDecisionInputTokens,
  geminiDecisionOutputTokens,
  type GeminiDecisionPayload,
  type GeminiDecisionTransportResult,
} from "./geminiDecisions.ts";
import {
  geminiDecisionQuota,
  type GeminiDecisionQuota,
  type GeminiDecisionQuotaCredential,
} from "./geminiDecisionQuota.ts";

const MAX_UPSTREAM_ATTEMPTS = 4;
const TOTAL_DEADLINE_MS = 45_000;
const ATTEMPT_TIMEOUT_MS = 20_000;
const RETRYABLE_STATUS = new Set([401, 402, 403, 408, 429, 500, 502, 503, 504]);
const ENV_CONNECTION_ID = "env:GEMINI_API_KEY";

type AllowedConnections = string[] | null;

export type GeminiDecisionUsage = {
  inputTokens: number;
  outputTokens: number;
  connectionId: string;
  startedAt: number;
};
/** Records a successful decision; resolves to the USD cost it recorded (0 when unpriced). */
export type RecordDecisionUsage = (usage: GeminiDecisionUsage) => Promise<number>;

export type GeminiDecisionCredential = GeminiDecisionQuotaCredential & {
  apiKey?: string | null;
  connectionId?: string | null;
  projectId?: string | null;
  id?: string | null;
  testStatus?: string | null;
  lastErrorAt?: string | null;
  rateLimitedUntil?: string | null;
  providerSpecificData?: Record<string, unknown> | null;
};

type RecoverySnapshot = {
  testStatus: string | null;
  lastErrorAt: string | null;
  rateLimitedUntil: string | null;
};

export type GeminiDecisionWorkflowDeps = {
  select: (allowed: AllowedConnections, excluded: string[]) => Promise<unknown>;
  unusable: (credentials: unknown) => Response | null;
  getConnections: () => Promise<unknown[]>;
  markUnavailable: (
    credentials: GeminiDecisionCredential,
    response: GeminiDecisionTransportResult,
    message: string
  ) => Promise<void>;
  clearRecovered: (
    credentials: GeminiDecisionCredential,
    snapshot: RecoverySnapshot
  ) => Promise<void>;
  logAttempt: (
    response: GeminiDecisionTransportResult,
    credentials: GeminiDecisionCredential,
    error: string | null
  ) => void;
  decorateSuccessHeaders: (
    headers: Headers,
    body: Record<string, unknown>,
    duration: number,
    costUsd: number
  ) => void;
  /** Test seam: Google transport (safeOutboundFetch bypasses a patched globalThis.fetch). */
  fetchImpl?: typeof fetch;
  /** Pre-dispatch quota tracker; defaults to Slim's Gemini tracker. */
  quota?: GeminiDecisionQuota;
};

type FailureState = {
  attempts: number;
  /** A failure (upstream or local pre-dispatch) has been recorded. */
  failed: boolean;
  status: number;
  message: string;
  retryAfter: string | null;
  code: string | null;
  /** Set while the latest failure is a local pre-dispatch 429. */
  trusted: TrustedGeminiPreDispatchRejection | null;
};

type AttemptContext = {
  body: GeminiDecisionPayload;
  selected: unknown;
  state: FailureState;
  tried: Set<string>;
  exhaustedProjects: Set<string>;
  signal: AbortSignal;
  started: number;
  remaining: number;
  recordUsage: RecordDecisionUsage;
  deps: GeminiDecisionWorkflowDeps;
};

type AttemptResult =
  { kind: "response"; response: Response } | { kind: "continue" } | { kind: "stop" };

function projectIdOf(credentials: GeminiDecisionCredential): string | null {
  const data = credentials.providerSpecificData;
  const possible = credentials.projectId || data?.googleProjectId || data?.projectId;
  return typeof possible === "string" && possible.trim() ? possible.trim() : null;
}

/** Quota is Google-project scoped. Sibling keys must not consume the retry budget. */
async function excludeProjectSiblings(
  project: string,
  excluded: Set<string>,
  deps: GeminiDecisionWorkflowDeps
): Promise<void> {
  try {
    for (const connection of await deps.getConnections()) {
      const sibling = connection as GeminiDecisionCredential;
      if (projectIdOf(sibling) === project && sibling.id) excluded.add(sibling.id);
    }
  } catch {
    // The selection loop still excludes each selected connection permanently.
  }
}

function upstreamErrorCode(body: Record<string, unknown> | null): string | null {
  const error = body?.error;
  if (!error || typeof error !== "object" || Array.isArray(error)) return null;
  const code = (error as Record<string, unknown>).code;
  return typeof code === "string" ? code : null;
}

function recordFailure(
  state: FailureState,
  response: GeminiDecisionTransportResult,
  error: string | null
): void {
  state.failed = true;
  state.status = response.status;
  state.message = error
    ? sanitizeErrorMessage(error).slice(0, 350)
    : `Google Decisions returned HTTP ${response.status}`;
  state.retryAfter = response.headers.get("retry-after");
  state.code = upstreamErrorCode(response.body);
  state.trusted = null;
}

function finalFailure(state: FailureState): Response {
  const response = errorResponse(
    state.status,
    state.message,
    state.code ? { code: state.code } : undefined
  );
  if (state.retryAfter && /^\d+(?:\.\d+)?$/.test(state.retryAfter)) {
    response.headers.set("Retry-After", String(Math.ceil(Number(state.retryAfter))));
  }
  return state.trusted ? markTrustedGeminiPreDispatchResponse(response, state.trusted) : response;
}

function jsonSuccess(
  body: Record<string, unknown>,
  duration: number,
  costUsd: number,
  context: AttemptContext
): Response {
  const headers = new Headers({ "Content-Type": "application/json" });
  context.deps.decorateSuccessHeaders(headers, body, duration, costUsd);
  headers.set("X-OmniRoute-Decisions-Attempts", String(context.state.attempts));
  return new Response(JSON.stringify(body), { status: 200, headers });
}

async function markFailedCredential(
  context: AttemptContext,
  credentials: GeminiDecisionCredential,
  response: GeminiDecisionTransportResult
): Promise<void> {
  const project = projectIdOf(credentials);
  if (project && response.status === 429) {
    context.exhaustedProjects.add(project);
    await excludeProjectSiblings(project, context.tried, context.deps);
  }
  if (!credentials.connectionId || credentials.connectionId === ENV_CONNECTION_ID) return;
  try {
    await context.deps.markUnavailable(credentials, response, context.state.message);
  } catch {
    // Local retry exclusion still applies if persisting cooldown fails.
  }
}

async function recoverDecisionSuccess(
  context: AttemptContext,
  credentials: GeminiDecisionCredential,
  snapshot: RecoverySnapshot,
  body: Record<string, unknown>
): Promise<Response> {
  const costUsd = await context
    .recordUsage({
      inputTokens: geminiDecisionInputTokens(body),
      outputTokens: geminiDecisionOutputTokens(body),
      connectionId: credentials.connectionId!,
      startedAt: context.started,
    })
    .catch(() => 0);
  try {
    await context.deps.clearRecovered(credentials, snapshot);
  } catch {
    // A failed cleanup must not hide a successful answer.
  }
  return jsonSuccess(body, Date.now() - context.started, costUsd, context);
}

type PreparedCredential =
  | { kind: "ready"; credentials: GeminiDecisionCredential }
  | { kind: "stop" }
  | { kind: "continue" };

function prepareCredential(context: AttemptContext): PreparedCredential {
  const credentials = context.selected as GeminiDecisionCredential;
  const id = credentials.connectionId;
  if (!id || context.tried.has(id) || !credentials.apiKey) return { kind: "stop" };
  context.tried.add(id);
  const project = projectIdOf(credentials);
  if (project && context.exhaustedProjects.has(project)) return { kind: "continue" };
  return { kind: "ready", credentials };
}

function snapshotOf(credentials: GeminiDecisionCredential): RecoverySnapshot {
  return {
    testStatus: credentials.testStatus ?? null,
    lastErrorAt: credentials.lastErrorAt ?? null,
    rateLimitedUntil: credentials.rateLimitedUntil ?? null,
  };
}

/** Reserve quota, call Google once, settle quota. Null = refused locally (no upstream call). */
async function dispatchAttempt(
  context: AttemptContext,
  credentials: GeminiDecisionCredential
): Promise<GeminiDecisionTransportResult | null> {
  const quota = context.deps.quota ?? geminiDecisionQuota;
  const reserved = quota.reserve(credentials);
  if (reserved.rejection) {
    recordFailure(context.state, reserved.rejection, reserved.rejection.transportError);
    context.state.trusted = reserved.trusted;
    return null;
  }
  context.state.attempts++;
  const result = await executeGeminiDecision(context.body, credentials.apiKey!, {
    signal: context.signal,
    timeoutMs: Math.min(ATTEMPT_TIMEOUT_MS, context.remaining),
    fetchImpl: context.deps.fetchImpl,
  });
  quota.settle(result, credentials, reserved.reservation);
  return result;
}

async function handleAttemptResult(
  context: AttemptContext,
  credentials: GeminiDecisionCredential,
  snapshot: RecoverySnapshot,
  response: GeminiDecisionTransportResult
): Promise<AttemptResult> {
  const error = response.transportError || geminiDecisionErrorText(response.body);
  context.deps.logAttempt(response, credentials, error);
  if (response.status === 200 && response.body) {
    const success = await recoverDecisionSuccess(context, credentials, snapshot, response.body);
    return { kind: "response", response: success };
  }
  if (response.status === 499) {
    return { kind: "response", response: errorResponse(499, "Client request cancelled") };
  }
  recordFailure(context.state, response, error);
  // A local timeout says nothing about the key: no cooldown and no sibling retry.
  if (response.timedOut || !RETRYABLE_STATUS.has(response.status)) return { kind: "stop" };
  await markFailedCredential(context, credentials, response);
  return { kind: "continue" };
}

/** One selected connection is either dispatched once, skipped, or stopped. */
async function attemptDecision(context: AttemptContext): Promise<AttemptResult> {
  const unavailable = context.deps.unusable(context.selected);
  if (unavailable) {
    const response = context.state.failed ? finalFailure(context.state) : unavailable;
    return { kind: "response", response };
  }
  const prepared = prepareCredential(context);
  if (prepared.kind === "stop") return { kind: "stop" };
  if (prepared.kind === "continue") return { kind: "continue" };
  const { credentials } = prepared as { kind: "ready"; credentials: GeminiDecisionCredential };
  const snapshot = snapshotOf(credentials);
  const response = await dispatchAttempt(context, credentials);
  if (!response) return { kind: "continue" };
  return handleAttemptResult(context, credentials, snapshot, response);
}

function initialState(): FailureState {
  return {
    attempts: 0,
    failed: false,
    status: 503,
    message: "No eligible Gemini credentials for Decisions API",
    retryAfter: null,
    code: null,
    trusted: null,
  };
}

export async function handleGeminiDecisionRequest(
  body: GeminiDecisionPayload,
  allowedConnections: AllowedConnections,
  signal: AbortSignal,
  recordUsage: RecordDecisionUsage,
  deps: GeminiDecisionWorkflowDeps
): Promise<Response> {
  const started = Date.now();
  const tried = new Set<string>();
  const exhaustedProjects = new Set<string>();
  const state = initialState();

  while (state.attempts < MAX_UPSTREAM_ATTEMPTS) {
    if (signal.aborted) return errorResponse(499, "Client request cancelled");
    const remaining = TOTAL_DEADLINE_MS - (Date.now() - started);
    if (remaining <= 0) break;
    const selected = await deps.select(allowedConnections, Array.from(tried));
    if (!selected) break;
    const outcome = await attemptDecision({
      body,
      selected,
      state,
      tried,
      exhaustedProjects,
      signal,
      started,
      remaining,
      recordUsage,
      deps,
    });
    if (outcome.kind === "response") return outcome.response;
    if (outcome.kind === "stop") break;
  }
  return finalFailure(state);
}
