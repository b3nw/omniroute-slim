/**
 * POST /v1/decisions — native Gemini Decisions (`gemini/gemini-decision-1`, #20079).
 * Validation, the API key policy (always on the canonical qualified model, so
 * `blockedModels: ["gemini/*"]` cannot be bypassed with the bare id), the key's connection
 * scope (fail closed) and its provider/model token limits stay at the HTTP edge. The schema
 * bounds every collection before any per-item validation. Credential rotation, Slim's Gemini
 * quota parity and the Google transport are handled in open-sse/handlers.
 */
import { CORS_HEADERS } from "@/shared/utils/cors";
import {
  clearRecoveredProviderState,
  getProviderCredentialsWithQuotaPreflight,
  markAccountUnavailable,
} from "@/sse/services/auth";
import { getProviderConnections } from "@/lib/db/providers";
import { saveCallLog } from "@/lib/usageDb";
import { generateRequestId } from "@/shared/utils/requestId";
import { attachOmniRouteMetaHeaders } from "@/domain/omnirouteResponseMeta";
import { OMNIROUTE_RESPONSE_HEADERS } from "@/shared/constants/headers";
import { enforceApiKeyPolicy, type ApiKeyMetadata } from "@/shared/utils/apiKeyPolicy";
import { isValidationFailure, validateBody } from "@/shared/validation/helpers";
import {
  geminiDecisionsSchema,
  GEMINI_DECISION_MODEL,
  GEMINI_DECISION_PUBLIC_MODEL,
} from "@/shared/validation/schemas/geminiDecisions";
import {
  handleGeminiDecisionRequest,
  type GeminiDecisionWorkflowDeps,
  type RecordDecisionUsage,
} from "@omniroute/open-sse/handlers/geminiDecisionWorkflow.ts";
import {
  geminiDecisionInputTokens,
  geminiDecisionOutputTokens,
} from "@omniroute/open-sse/handlers/geminiDecisions.ts";
import { errorResponse, sanitizeErrorMessage } from "@omniroute/open-sse/utils/error.ts";
import { GEMINI_ENV_CONNECTION_ID } from "@/lib/providers/gemini";
import {
  createDecisionUsageRecorder,
  decisionCredentialRejection,
  decisionTokenLimitRejection,
  DECISION_CONNECTION_PIN_HEADER,
  DECISION_MODEL_POLICY,
  resolveDecisionConnectionScope,
  type DecisionUsageTarget,
} from "@/app/api/v1/_shared/decisionAccess";

const DECISIONS_PATH = "/v1/decisions";

const decisionWorkflowDeps: GeminiDecisionWorkflowDeps = {
  select: (allowed, excluded) =>
    getProviderCredentialsWithQuotaPreflight("gemini", null, allowed, GEMINI_DECISION_MODEL, {
      excludeConnectionIds: excluded,
    }),
  unusable: (selected) => (selected ? decisionCredentialRejection("gemini", selected) : null),
  getConnections: () => getProviderConnections({ provider: "gemini" }),
  markUnavailable: async (credentials, response, message) => {
    await markAccountUnavailable(
      credentials.connectionId!,
      response.status,
      message,
      "gemini",
      GEMINI_DECISION_MODEL,
      null,
      { headers: response.headers, upstreamDetails: response.body ?? undefined }
    );
  },
  clearRecovered: async (credentials, snapshot) => {
    if (credentials.connectionId === GEMINI_ENV_CONNECTION_ID) return;
    await clearRecoveredProviderState(credentials, snapshot);
  },
  logAttempt: (response, credentials, error) => {
    void saveCallLog({
      method: "POST",
      path: DECISIONS_PATH,
      status: response.status,
      model: GEMINI_DECISION_PUBLIC_MODEL,
      provider: "gemini",
      duration: response.latencyMs,
      connectionId: credentials.connectionId || null,
      tokens: {
        prompt_tokens: geminiDecisionInputTokens(response.body),
        completion_tokens: geminiDecisionOutputTokens(response.body),
      },
      ...(error ? { error: sanitizeErrorMessage(error).slice(0, 400) } : {}),
    }).catch(() => {});
  },
  decorateSuccessHeaders: (headers, body, duration, costUsd) => {
    Object.entries(CORS_HEADERS).forEach(([key, value]) => headers.set(key, value));
    attachOmniRouteMetaHeaders(headers, {
      provider: "gemini",
      model: GEMINI_DECISION_PUBLIC_MODEL,
      costUsd,
      usage: { input: geminiDecisionInputTokens(body), output: geminiDecisionOutputTokens(body) },
      latencyMs: duration,
      requestId: generateRequestId(),
    });
    // Google Decisions has no verified USD price: never claim a $0 call.
    if (!(costUsd > 0)) headers.delete(OMNIROUTE_RESPONSE_HEADERS.responseCost);
  },
};

function usageTarget(apiKeyInfo: ApiKeyMetadata | null): DecisionUsageTarget {
  return {
    provider: "gemini",
    model: GEMINI_DECISION_PUBLIC_MODEL,
    endpoint: DECISIONS_PATH,
    apiKeyInfo,
  };
}

function usageRecorder(target: DecisionUsageTarget): RecordDecisionUsage {
  const record = createDecisionUsageRecorder(target);
  return (usage) =>
    record({
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      reportedCostUsd: null,
      connectionId: usage.connectionId,
      latencyMs: Date.now() - usage.startedAt,
    });
}

export async function dispatchGeminiDecision(
  request: Request,
  raw: unknown,
  workflow: typeof handleGeminiDecisionRequest = handleGeminiDecisionRequest
): Promise<Response> {
  if (!request.headers.get("content-type")?.toLowerCase().startsWith("application/json")) {
    return errorResponse(415, "Content-Type must be application/json");
  }
  const validation = validateBody(geminiDecisionsSchema, raw);
  if (isValidationFailure(validation)) return errorResponse(400, validation.error.message);

  // Always authorize the canonical provider-qualified name, as the model actually called.
  const policy = await enforceApiKeyPolicy(
    request,
    GEMINI_DECISION_PUBLIC_MODEL,
    DECISION_MODEL_POLICY
  );
  if (policy.rejection) return policy.rejection;
  const scope = await resolveDecisionConnectionScope(
    policy.apiKeyInfo,
    request.headers.get(DECISION_CONNECTION_PIN_HEADER)
  );
  if (scope.rejection) return scope.rejection;
  const target = usageTarget(policy.apiKeyInfo);
  const tokenLimit = decisionTokenLimitRejection(target);
  if (tokenLimit) return tokenLimit;

  return workflow(
    validation.data,
    scope.allowedConnections,
    request.signal,
    usageRecorder(target),
    decisionWorkflowDeps
  );
}
