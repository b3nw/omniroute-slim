import { handleVideoGeneration } from "@omniroute/open-sse/handlers/videoGeneration.ts";
import { runWithCallLogApiKeyContext } from "@/lib/usage/callLogApiKeyContext";
import { resolveVideoCredentialProvider } from "@omniroute/open-sse/handlers/videoGeneration/googleFlow.ts";
import {
  getProviderCredentialsWithQuotaPreflight,
  clearRecoveredProviderState,
} from "@/sse/services/auth";
import { dispatchMediaOnConnection } from "@/sse/services/mediaConnectionDispatch";
import { getVideoProvider } from "@omniroute/open-sse/config/videoRegistry.ts";
import { errorResponse } from "@omniroute/open-sse/utils/error.ts";
import { HTTP_STATUS } from "@omniroute/open-sse/config/constants.ts";
import * as log from "@/sse/utils/logger";
import { enforceApiKeyPolicy } from "@/shared/utils/apiKeyPolicy";
import { rateLimitedProviderResponse } from "@/app/api/v1/_shared/rateLimit";
import {
  failedMediaGenerationResponse,
  isMediaGenerationFailure,
  mediaGenerationOptionsResponse,
  promptRequiredResponse,
  readMediaGenerationBody,
  successfulMediaGenerationResponse,
} from "@/app/api/v1/_shared/mediaGenerationRoute";
import type { MediaGenerationResultLike } from "@/app/api/v1/_shared/mediaGenerationRoute";
import { getSpecialtyModelsResponse } from "@/app/api/v1/_shared/specialtyCatalog";
import {
  dispatchVideoWithConnectionProxy,
  isVideoPromptOptional,
  resolveLocalOverrideCredentials,
  resolveScopedVideoCredentialScope,
  resolveVideoModelTarget,
  validateVideoCredentialsResult,
} from "@/app/api/v1/_shared/videoModelResolution";
import type { VideoCredentialsCheck } from "@/app/api/v1/_shared/videoModelResolution";

export const dynamic = "force-dynamic";

function videoCredentialsErrorResponse(
  provider: string,
  check: Extract<VideoCredentialsCheck, { ok: false }>
): Response {
  return check.rateLimited
    ? rateLimitedProviderResponse(provider, check.rateLimited)
    : errorResponse(check.status, check.error);
}

/**
 * Handle CORS preflight
 */
export async function OPTIONS() {
  return mediaGenerationOptionsResponse();
}

/**
 * GET /v1/videos/generations — list available video models
 */
export async function GET(request?: Request) {
  return getSpecialtyModelsResponse(
    request,
    "/v1/videos/generations",
    (model) => model.type === "video"
  );
}

/**
 * POST /v1/videos/generations — generate videos
 */
async function postHandler(request, context) {
  const parsed = await readMediaGenerationBody(request, log, "VIDEO");
  if (parsed.state === "invalid") {
    return parsed.response;
  }
  const body = parsed.body;
  const startTime = Date.now();

  // Enforce API key policies (model restrictions + budget limits)
  const policy = await enforceApiKeyPolicy(request, body.model);
  if (policy.rejection) return policy.rejection;

  // Bind API-key identity for every call log and usage row this request emits.
  // Without it every video row lands with api_key_id NULL, which mis-buckets per-key
  // usage into "unknown" and makes the row unmatchable against recorded per-key costs.
  // Handlers fan out into provider helpers that write their own logs, so request-scoped
  // storage is what keeps attribution attached without threading identity through every
  // handler.
  const withApiKeyContext = <TResult>(callback: () => TResult): TResult =>
    runWithCallLogApiKeyContext(
      {
        apiKeyId: policy.apiKeyInfo?.id ?? null,
        apiKeyName: policy.apiKeyInfo?.name ?? null,
      },
      callback
    );

  // Detect a combo name and divert to full video combo execution, mirroring
  // the images route. Checks before the provider lookup — and before the
  // prompt-required check below — so a combo name is never rejected as an
  // invalid `provider/model` id or against the wrong model's prompt rules:
  // /v1/models advertises these names, and prompt requirements depend on the
  // resolved target, which for a combo is only known after expansion.
  if (body.model && typeof body.model === "string" && !body.model.includes("/")) {
    const { getComboByName } = await import("@/lib/db/combos");
    const combo = await getComboByName(body.model);
    if (combo) {
      const { executeVideoCombo } = await import("@omniroute/open-sse/services/videoCombo");
      return withApiKeyContext(() =>
        executeVideoCombo(body.model, body, { request, policy }, startTime, log)
      );
    }
  }

  // Parse model to get provider — checks the built-in registry, then custom
  // OpenAI-compatible provider nodes tagged with the "videos" endpoint.
  const resolvedTarget = await resolveVideoModelTarget(body.model);
  if (resolvedTarget.blockedByDisabledHost) {
    return errorResponse(
      HTTP_STATUS.BAD_REQUEST,
      `No active connection for video provider: ${resolvedTarget.blockedProvider}`
    );
  }
  const { provider, model: requestedModel, isCustomModel } = resolvedTarget;
  if (!provider) {
    return errorResponse(
      HTTP_STATUS.BAD_REQUEST,
      `Invalid video model: ${body.model}. Use format: provider/model`
    );
  }

  if (!isVideoPromptOptional(resolvedTarget)) {
    const promptError = promptRequiredResponse(body);
    if (promptError) return promptError;
  }

  // Check provider config for auth bypass
  const providerConfig = getVideoProvider(provider);

  // Every credential lookup stays inside the API key's allowedConnections ∩ the synced
  // target's hosts; a disjoint scope is rejected before any lookup or dispatch.
  const scope = resolveScopedVideoCredentialScope({
    apiKeyAllowedConnections: policy.apiKeyInfo?.allowedConnections,
    targetAllowedConnectionIds: resolvedTarget.allowedConnectionIds,
  });
  if (scope.denied) return errorResponse(HTTP_STATUS.BAD_REQUEST, scope.reason);

  // Get credentials — skip for local providers (authType: "none").
  // Google Flow has no standalone connection: it reuses the Antigravity Google
  // OAuth credential (resolveVideoCredentialProvider maps googleflow → antigravity).
  let credentials = null;
  if (providerConfig && providerConfig.authType !== "none") {
    credentials = await getProviderCredentialsWithQuotaPreflight(
      resolveVideoCredentialProvider(provider),
      null,
      scope.allowedConnections
    );
    const check = validateVideoCredentialsResult(provider, credentials);
    if (!check.ok) return videoCredentialsErrorResponse(provider, check);
  } else if (isCustomModel) {
    credentials = await getProviderCredentialsWithQuotaPreflight(
      provider,
      null,
      scope.allowedConnections,
      requestedModel,
      { surface: "videos" }
    );
    const check = validateVideoCredentialsResult(provider, credentials, { custom: true });
    if (!check.ok) return videoCredentialsErrorResponse(provider, check);
  } else if (providerConfig?.authType === "none") {
    credentials = await resolveLocalOverrideCredentials(provider, scope);
  }

  // A provider alias (`ollama/x` for ollama-local) must reach upstream as the bare id.
  const dispatchBody =
    isCustomModel && requestedModel ? { ...body, model: `${provider}/${requestedModel}` } : body;
  const generateVideo = (attemptCredentials): Promise<MediaGenerationResultLike> =>
    handleVideoGeneration({
      body: dispatchBody,
      credentials: attemptCredentials,
      log,
      ...(isCustomModel && { resolvedProvider: provider }),
      signal: request.signal,
    });

  // RenderHour runs a billed job on the connection: bind its proxy and refresh an expiring
  // OAuth token before anything is submitted, as the images route does.
  const result: MediaGenerationResultLike = await withApiKeyContext(() =>
    providerConfig?.format === "renderhour-video"
      ? dispatchMediaOnConnection({
          provider,
          credentials,
          run: generateVideo,
          fail: (status, error) => ({ success: false, status, error }),
        })
      : dispatchVideoWithConnectionProxy({
          credentials,
          provider,
          apiKeyId: policy.apiKeyInfo?.id,
          log,
          run: () => generateVideo(credentials),
        })
  );

  if (isMediaGenerationFailure(result)) {
    return failedMediaGenerationResponse(result, "Video generation provider error");
  }

  await clearRecoveredProviderState(credentials);
  return successfulMediaGenerationResponse({
    result: { data: result.data },
    billingMode: "video",
    provider,
    model: body.model,
    startTime,
    duration: body.duration,
  });
}

export const POST = postHandler;
