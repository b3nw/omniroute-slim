/**
 * POST /v1/decisions — native OpenAI and Gemini Decisions (#18838, #20079).
 *
 * Route auth + body-independent key policy → bounded body read (the Gemini 145 MiB cap plus a
 * raw-byte structure check before parsing; the OpenAI 4 MiB cap is applied to the actual bytes
 * once the model is known) → dispatch by model. Each model keeps its own
 * wire schema. OpenAI: Zod → model resolution → API key policy on the qualified model →
 * key connection scope (fail closed) → provider/model token limits → scoped credential
 * selection with quota preflight → guarded transport. Gemini: see geminiDecisionsRoute.ts.
 */
import { handleOpenAiDecisionsProxy } from "@omniroute/open-sse/handlers/openaiDecisions.ts";
import {
  MAX_DECISIONS_REQUEST_BYTES,
  OPENAI_DECISIONS_PROVIDER_ID,
  openAiDecisionsRequestSchema,
  resolveOpenAiDecisionModel,
} from "@omniroute/open-sse/services/decision/native/openaiDecisions.ts";
import type { DecisionTransport } from "@omniroute/open-sse/services/decision/transport.ts";
import type { handleGeminiDecisionRequest } from "@omniroute/open-sse/handlers/geminiDecisionWorkflow.ts";
import { errorResponse } from "@omniroute/open-sse/utils/error.ts";
import { HTTP_STATUS } from "@omniroute/open-sse/config/constants.ts";
import {
  clearRecoveredProviderState,
  getProviderCredentialsWithQuotaPreflight,
} from "@/sse/services/auth";
import { enforceApiKeyPolicy } from "@/shared/utils/apiKeyPolicy";
import { isValidationFailure, validateBody } from "@/shared/validation/helpers";
import {
  GEMINI_DECISION_MODEL,
  GEMINI_DECISION_PUBLIC_MODEL,
  MAX_DECISIONS_REQUEST_BYTES as MAX_GEMINI_DECISIONS_REQUEST_BYTES,
} from "@/shared/validation/schemas/geminiDecisions";
import { dispatchGeminiDecision } from "@/app/api/v1/_shared/geminiDecisionsRoute";
import {
  admitDecisionRequest,
  createDecisionUsageRecorder,
  decisionBodyTooLarge,
  decisionCorsOptionsResponse,
  decisionCredentialRejection,
  decisionTokenLimitRejection,
  DECISION_CONNECTION_PIN_HEADER,
  DECISION_MODEL_POLICY,
  readDecisionJson,
  resolveDecisionConnectionScope,
  type DecisionUsageTarget,
} from "@/app/api/v1/_shared/decisionAccess";
import {
  resolveVerifiedInternalRequestType,
  runWithCallLogRequestType,
} from "@/lib/usage/callLogRequestTypeContext";

export interface DecisionsRouteDeps {
  /** Test seam; production leaves through the guarded decision transport. */
  transport?: DecisionTransport;
  /** Test seam for the validated, key-scoped Gemini workflow. */
  geminiWorkflow?: typeof handleGeminiDecisionRequest;
}

function isGeminiModel(body: unknown): boolean {
  const model = (body as { model?: unknown } | null)?.model;
  return model === GEMINI_DECISION_MODEL || model === GEMINI_DECISION_PUBLIC_MODEL;
}

async function postHandler(request: Request, deps: DecisionsRouteDeps): Promise<Response> {
  // A refused key never gets a body of up to the Gemini cap buffered and parsed.
  const refused = await admitDecisionRequest(request);
  if (refused) return refused;
  const read = await readDecisionJson(request, MAX_GEMINI_DECISIONS_REQUEST_BYTES);
  if (read instanceof Response) return read;
  if (isGeminiModel(read.body)) {
    return dispatchGeminiDecision(request, read.body, deps.geminiWorkflow);
  }
  const declared = Number(request.headers.get("content-length"));
  if (declared > MAX_DECISIONS_REQUEST_BYTES || read.bytes > MAX_DECISIONS_REQUEST_BYTES) {
    return decisionBodyTooLarge(MAX_DECISIONS_REQUEST_BYTES);
  }
  return postOpenAiDecision(request, read.body, deps);
}

async function postOpenAiDecision(
  request: Request,
  raw: unknown,
  deps: DecisionsRouteDeps
): Promise<Response> {
  const validation = validateBody(openAiDecisionsRequestSchema, raw);
  if (isValidationFailure(validation)) {
    return errorResponse(HTTP_STATUS.BAD_REQUEST, validation.error.message);
  }
  const body = validation.data;
  const model = resolveOpenAiDecisionModel(body.model);
  if (!model) {
    return errorResponse(
      HTTP_STATUS.BAD_REQUEST,
      `Unknown Decisions model: ${body.model}. POST /v1/decisions serves "openai/gpt-6-luna" and "gemini/gemini-decision-1"; ` +
        `System One models (typesafe/…, jev-*, openrouter/…) use POST /v1/systemone.`
    );
  }

  // Key policy before any credential is read: model allowlist, endpoint category, budget.
  const policy = await enforceApiKeyPolicy(request, model.qualified, DECISION_MODEL_POLICY);
  if (policy.rejection) return policy.rejection;
  const scope = await resolveDecisionConnectionScope(
    policy.apiKeyInfo,
    request.headers.get(DECISION_CONNECTION_PIN_HEADER)
  );
  if (scope.rejection) return scope.rejection;
  const usageTarget: DecisionUsageTarget = {
    provider: OPENAI_DECISIONS_PROVIDER_ID,
    model: model.qualified,
    endpoint: "/v1/decisions",
    apiKeyInfo: policy.apiKeyInfo,
  };
  const tokenLimit = decisionTokenLimitRejection(usageTarget);
  if (tokenLimit) return tokenLimit;

  const credentials = await getProviderCredentialsWithQuotaPreflight(
    OPENAI_DECISIONS_PROVIDER_ID,
    null,
    scope.allowedConnections,
    model.upstream
  );
  const unusable = decisionCredentialRejection(OPENAI_DECISIONS_PROVIDER_ID, credentials);
  if (unusable) return unusable;

  const response = await handleOpenAiDecisionsProxy({
    path: new URL(request.url).pathname,
    model,
    body,
    credentials: credentials as Parameters<typeof handleOpenAiDecisionsProxy>[0]["credentials"],
    transport: deps.transport,
    signal: request.signal ?? null,
    recordUsage: createDecisionUsageRecorder(usageTarget),
  });
  if (response.ok) await clearRecoveredProviderState(credentials).catch(() => {});
  return response;
}

export function createDecisionsRouteHandlers(deps: DecisionsRouteDeps = {}) {
  return {
    OPTIONS: decisionCorsOptionsResponse,
    POST: (request: Request): Promise<Response> => {
      // Internal probes (dashboard model tests) keep their call-log attribution.
      const internalType = resolveVerifiedInternalRequestType(request);
      if (!internalType) return postHandler(request, deps);
      return runWithCallLogRequestType(internalType, () => postHandler(request, deps));
    },
  };
}
