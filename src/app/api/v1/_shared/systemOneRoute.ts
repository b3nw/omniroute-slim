/**
 * POST/GET handler for /v1/systemone (#13987). Route auth + body-independent key policy →
 * bounded JSON (4 MiB, structure-checked) + Zod → model resolution →
 * API key policy on the qualified model → key connection scope (fail closed) → provider/model
 * token limits → scoped credential selection with quota preflight → proxy, with Slim
 * usage/spend accounting.
 */

import type { z } from "zod";
import {
  handleSystemOneProxy,
  type SystemOneCredentials,
} from "@omniroute/open-sse/handlers/systemOne.ts";
import {
  resolveSystemOneTarget,
  type SystemOneTarget,
} from "@omniroute/open-sse/config/systemOneRegistry.ts";
import {
  getProviderCredentialsWithQuotaPreflight,
  clearRecoveredProviderState,
} from "@/sse/services/auth";
import { MAX_DECISIONS_REQUEST_BYTES } from "@omniroute/open-sse/services/decision/native/openaiDecisions.ts";
import { errorResponse } from "@omniroute/open-sse/utils/error.ts";
import { HTTP_STATUS } from "@omniroute/open-sse/config/constants.ts";
import { enforceApiKeyPolicy } from "@/shared/utils/apiKeyPolicy";
import { v1SystemOneSchema } from "@/shared/validation/schemas";
import { isValidationFailure, validateBody } from "@/shared/validation/helpers";
import { getSpecialtyModelsResponse } from "@/app/api/v1/_shared/specialtyCatalog";
import {
  admitDecisionRequest,
  createDecisionUsageRecorder,
  decisionCorsOptionsResponse,
  decisionCredentialRejection,
  decisionTokenLimitRejection,
  DECISION_CONNECTION_PIN_HEADER,
  DECISION_ENDPOINT_POLICY,
  DECISION_MODEL_POLICY,
  readDecisionJson,
  resolveDecisionCatalogScope,
  resolveDecisionConnectionScope,
  type DecisionUsageTarget,
} from "@/app/api/v1/_shared/decisionAccess";
import { filterDecisionRowsToScope } from "@/app/api/v1/_shared/decisionModelProjection";
import {
  resolveVerifiedInternalRequestType,
  runWithCallLogRequestType,
} from "@/lib/usage/callLogRequestTypeContext";

/** A unified-catalog row served by /v1/systemone (type "decisions"). */
export function isSystemOneCatalogModel(model: Record<string, unknown>): boolean {
  if (model.type === "decisions") return true;
  const endpoints = model.supported_endpoints;
  return Array.isArray(endpoints) && endpoints.includes("decisions");
}

/**
 * Decisions models advertised by the unified catalog (type "decisions"), behind the key's
 * endpoint policy and limited to rows a connection inside the key's scope can serve.
 */
export function systemOneModelsGet(pathname: string) {
  return async (request?: Request): Promise<Response> => {
    const catalogRequest = request ?? new Request(`http://localhost${pathname}`);
    const policy = await enforceApiKeyPolicy(catalogRequest, null, DECISION_ENDPOINT_POLICY);
    if (policy.rejection) return policy.rejection;
    const scope = await resolveDecisionCatalogScope(policy.apiKeyInfo);
    if (scope.rejection) return scope.rejection;

    const response = await getSpecialtyModelsResponse(
      catalogRequest,
      pathname,
      isSystemOneCatalogModel
    );
    if (!response.ok || scope.allowedConnections === null) return response;
    const payload = (await response.json()) as { data?: Record<string, unknown>[] };
    const data = await filterDecisionRowsToScope(payload.data ?? [], scope.allowedConnections);
    const headers = new Headers(response.headers);
    headers.delete("content-length");
    return Response.json({ object: "list", data }, { status: response.status, headers });
  };
}

/** Key policy always sees the qualified id, so `blockedModels: ["typesafe/*"]` holds. */
function qualifiedSystemOneModel(target: SystemOneTarget): string {
  return `${target.provider}/${target.upstreamModel}`;
}

/** Streamed-byte cap (chunked bodies carry no Content-Length) + structure check, then Zod. */
async function readSystemOneBody(
  request: Request
): Promise<Response | z.infer<typeof v1SystemOneSchema>> {
  const read = await readDecisionJson(request, MAX_DECISIONS_REQUEST_BYTES);
  if (read instanceof Response) return read;
  const validation = validateBody(v1SystemOneSchema, read.body);
  if (isValidationFailure(validation)) {
    return errorResponse(HTTP_STATUS.BAD_REQUEST, validation.error.message);
  }
  return validation.data;
}

async function postHandler(request: Request): Promise<Response> {
  const refused = await admitDecisionRequest(request);
  if (refused) return refused;
  const body = await readSystemOneBody(request);
  if (body instanceof Response) return body;
  const model = typeof body.model === "string" ? body.model.trim() : undefined;
  const target = resolveSystemOneTarget(model);
  if (!target) {
    return errorResponse(
      HTTP_STATUS.BAD_REQUEST,
      `Unknown decisions model: ${model ?? "(missing)"}. Use "typesafe/<model>", ` +
        `a bare jev-* alias, or "openrouter/<vendor>/<model>" for OpenRouter-hosted decisions models.`
    );
  }

  const policy = await enforceApiKeyPolicy(
    request,
    qualifiedSystemOneModel(target),
    DECISION_MODEL_POLICY
  );
  if (policy.rejection) return policy.rejection;
  const scope = await resolveDecisionConnectionScope(
    policy.apiKeyInfo,
    request.headers.get(DECISION_CONNECTION_PIN_HEADER)
  );
  if (scope.rejection) return scope.rejection;
  // Usage is charged on the bare upstream model (like chat): check that same dimension.
  const usageTarget: DecisionUsageTarget = {
    provider: target.provider,
    model: target.upstreamModel,
    endpoint: "/v1/systemone",
    apiKeyInfo: policy.apiKeyInfo,
  };
  const tokenLimit = decisionTokenLimitRejection(usageTarget);
  if (tokenLimit) return tokenLimit;

  const credentials = await getProviderCredentialsWithQuotaPreflight(
    target.provider,
    null,
    scope.allowedConnections,
    target.upstreamModel
  );
  const unusable = decisionCredentialRejection(target.provider, credentials);
  if (unusable) return unusable;

  const response = await handleSystemOneProxy({
    path: new URL(request.url).pathname,
    target,
    body,
    // The sentinels were refused above; what is left is a real credential record.
    credentials: credentials as SystemOneCredentials,
    requestedModel: model ?? null,
    signal: request.signal ?? null,
    recordUsage: createDecisionUsageRecorder(usageTarget),
  });
  if (response.ok) await clearRecoveredProviderState(credentials).catch(() => {});
  return response;
}

export function createSystemOneRouteHandlers(pathname: string) {
  return {
    OPTIONS: decisionCorsOptionsResponse,
    GET: systemOneModelsGet(pathname),
    POST: (request: Request): Promise<Response> => {
      // Internal probes (dashboard model tests) keep their call-log attribution.
      const internalType = resolveVerifiedInternalRequestType(request);
      if (!internalType) return postHandler(request);
      return runWithCallLogRequestType(internalType, () => postHandler(request));
    },
  };
}
