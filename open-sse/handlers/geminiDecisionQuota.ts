/**
 * Slim Gemini quota parity for Gemini Decision 1 (#39; mirrors chat/embeddings/TTS):
 *
 * - before dispatch: reserve the RPM/RPD slot atomically (`gemini-decision-1` limits come
 *   from geminiRateLimits.json, tier/overrides from the connection); a local refusal is a
 *   trusted pre-dispatch 429 that rotates to a sibling key without cooling the connection;
 * - after the attempt: release the slot when nothing was sent (pre-send abort), feed real
 *   upstream 429 bodies to the self-heal / daily-lockout observer, and count the answer's
 *   input tokens against TPM/TPD on success.
 *
 * Every step fails open: quota bookkeeping never blocks or breaks a decision.
 */
import { GEMINI_DECISION_MODEL_ID } from "../config/decisionsProviders.ts";
import {
  incrementTokenUsage,
  releaseGeminiQuotaReservation,
  reserveGeminiPreDispatchLimit,
  type GeminiKeyTierSource,
  type GeminiQuotaReservation,
  type GeminiRateLimitOverrides,
} from "../services/geminiRateLimitTracker.ts";
import {
  observeGemini429Response,
  type TrustedGeminiPreDispatchRejection,
} from "../services/geminiQuotaSelfHeal.ts";
import {
  geminiDecisionInputTokens,
  type GeminiDecisionTransportResult,
} from "./geminiDecisions.ts";

export type GeminiDecisionQuotaCredential = GeminiKeyTierSource & {
  connectionId?: string | null;
  rateLimitOverrides?: GeminiRateLimitOverrides | Record<string, number> | null;
};

export interface GeminiDecisionQuotaReservation {
  reservation: GeminiQuotaReservation | null;
  /** A local pre-dispatch 429 — no upstream call was made. */
  rejection: GeminiDecisionTransportResult | null;
  /** Provenance for markTrustedGeminiPreDispatchResponse on the client-facing 429. */
  trusted: TrustedGeminiPreDispatchRejection | null;
}

export interface GeminiDecisionQuota {
  reserve(credentials: GeminiDecisionQuotaCredential): GeminiDecisionQuotaReservation;
  settle(
    result: GeminiDecisionTransportResult,
    credentials: GeminiDecisionQuotaCredential,
    reservation: GeminiQuotaReservation | null
  ): void;
}

const ALLOWED: GeminiDecisionQuotaReservation = {
  reservation: null,
  rejection: null,
  trusted: null,
};

function limitOptions(credentials: GeminiDecisionQuotaCredential) {
  return {
    connectionId: credentials.connectionId ?? null,
    rateLimitOverrides: (credentials.rateLimitOverrides ?? null) as GeminiRateLimitOverrides | null,
    credentials,
  };
}

function localRejection(limit: ReturnType<typeof reserveGeminiPreDispatchLimit>) {
  const message =
    limit.message || `Gemini rate limit reached for ${GEMINI_DECISION_MODEL_ID}. Try again later.`;
  const headers = new Headers({ "Content-Type": "application/json" });
  if (limit.retryAfterSeconds) headers.set("Retry-After", String(limit.retryAfterSeconds));
  const rejection: GeminiDecisionTransportResult = {
    status: 429,
    body: { error: { message, code: limit.errorCode ?? "GEMINI_RATE_LIMITED" } },
    headers,
    latencyMs: 0,
    timedOut: false,
    transportError: message,
    dispatched: false,
  };
  const trusted =
    limit.errorCode && limit.exhaustedBucket
      ? { code: limit.errorCode, bucket: limit.exhaustedBucket, retryAfterMs: limit.retryAfterMs }
      : null;
  return { reservation: null, rejection, trusted };
}

function reserve(credentials: GeminiDecisionQuotaCredential): GeminiDecisionQuotaReservation {
  try {
    const limit = reserveGeminiPreDispatchLimit(
      GEMINI_DECISION_MODEL_ID,
      limitOptions(credentials)
    );
    if (!limit.allowed) return localRejection(limit);
    return { ...ALLOWED, reservation: limit.reservation ?? null };
  } catch {
    return ALLOWED;
  }
}

function settle(
  result: GeminiDecisionTransportResult,
  credentials: GeminiDecisionQuotaCredential,
  reservation: GeminiQuotaReservation | null
): void {
  const connectionId = credentials.connectionId ?? null;
  try {
    if (!result.dispatched) {
      releaseGeminiQuotaReservation(reservation);
    } else if (result.status === 429) {
      observeGemini429Response(
        GEMINI_DECISION_MODEL_ID,
        result.body ?? result.transportError,
        connectionId
      );
    } else if (result.status === 200) {
      const tokens = geminiDecisionInputTokens(result.body);
      const options = limitOptions(credentials);
      incrementTokenUsage(GEMINI_DECISION_MODEL_ID, tokens, connectionId, Date.now(), options);
    }
  } catch {
    // fail-open: quota bookkeeping never breaks a decision
  }
}

export const geminiDecisionQuota: GeminiDecisionQuota = { reserve, settle };
