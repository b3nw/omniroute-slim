import { handleAudioSpeech } from "@omniroute/open-sse/handlers/audioSpeech.ts";
import {
  getProviderCredentialsWithQuotaPreflight,
  clearRecoveredProviderState,
} from "@/sse/services/auth";
import { dispatchMediaOnConnection } from "@/sse/services/mediaConnectionDispatch";
import { parseSpeechModel, getSpeechProvider } from "@omniroute/open-sse/config/audioRegistry.ts";
import { resolveDynamicAudioProviders } from "@/app/api/v1/_shared/audioProviderNodes";
import { errorResponse } from "@omniroute/open-sse/utils/error.ts";
import { HTTP_STATUS } from "@omniroute/open-sse/config/constants.ts";
import { enforceApiKeyPolicy } from "@/shared/utils/apiKeyPolicy";
import { v1AudioSpeechSchema } from "@/shared/validation/schemas";
import { isValidationFailure, validateBody } from "@/shared/validation/helpers";
import {
  isAllRateLimitedCredentials,
  rateLimitedProviderResponse,
} from "@/app/api/v1/_shared/rateLimit";
import { attachOmniRouteMetaToResponse } from "@/domain/omnirouteResponseMeta";
import { calculateModalCost } from "@/lib/usage/costCalculator";
import { generateRequestId } from "@/shared/utils/requestId";
import { getTrustedGeminiPreDispatchResponse } from "@omniroute/open-sse/services/geminiQuotaSelfHeal.ts";

/**
 * Handle CORS preflight
 */
export async function OPTIONS() {
  return new Response(null, {
    headers: {
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers": "*",
    },
  });
}

/**
 * POST /v1/audio/speech — text-to-speech
 * OpenAI TTS API compatible. Returns audio stream.
 */
async function postHandler(request, context) {
  let rawBody;
  try {
    rawBody = await request.json();
  } catch {
    return errorResponse(HTTP_STATUS.BAD_REQUEST, "Invalid JSON body");
  }

  const validation = validateBody(v1AudioSpeechSchema, rawBody);
  if (isValidationFailure(validation)) {
    return errorResponse(HTTP_STATUS.BAD_REQUEST, validation.error.message);
  }
  const body = validation.data;
  const startTime = Date.now();

  // Enforce API key policies (model restrictions + budget limits)
  const policy = await enforceApiKeyPolicy(request, body.model);
  if (policy.rejection) return policy.rejection;

  // Detect a combo name and divert to full speech combo execution, mirroring
  // the images route. Checks before parseSpeechModel so a combo name is never
  // rejected as an invalid `provider/model` id — /v1/models advertises these
  // names, so refusing them here made the catalogue dishonest.
  if (body.model && typeof body.model === "string" && !body.model.includes("/")) {
    const { getComboByName } = await import("@/lib/db/combos");
    const combo = await getComboByName(body.model);
    if (combo) {
      const { executeSpeechCombo } = await import("@omniroute/open-sse/services/speechCombo");
      return executeSpeechCombo(body.model, body, startTime);
    }
  }

  // Provider nodes eligible for speech: this route's own audio type plus general
  // chat/responses gateways. Remote hosts are opt-in (default OFF).
  const dynamicProviders = await resolveDynamicAudioProviders("/audio/speech", "audio-speech");

  const { provider, model: resolvedModel } = parseSpeechModel(body.model, dynamicProviders);
  if (!provider) {
    return errorResponse(
      HTTP_STATUS.BAD_REQUEST,
      `Invalid speech model: ${body.model}. Use format: provider/model`
    );
  }

  // Check provider config — hardcoded first, then dynamic
  const providerConfig =
    getSpeechProvider(provider) || dynamicProviders.find((dp) => dp.id === provider) || null;

  // Get credentials — skip for local providers (authType: "none").
  // For unpinned Gemini TTS requests, rotate past locally pre-dispatch-exhausted
  // connections (trusted WeakMap provenance) without mutating persistent cooldown state.
  const forcedConnectionId = request.headers?.get?.("x-omniroute-connection")?.trim() || null;
  const requiresAuth = Boolean(providerConfig && providerConfig.authType !== "none");
  const credentialKey = providerConfig?.credentialProviderId || provider;
  const excludedConnectionIds = new Set<string>();
  let lastGeminiPreDispatchResponse: Response | null = null;
  let credentials = null;
  let response: Response | null = null;

  const MAX_GEMINI_PREDISPATCH_ROTATIONS = 32;
  for (let attempt = 0; attempt < MAX_GEMINI_PREDISPATCH_ROTATIONS; attempt++) {
    credentials = null;
    if (requiresAuth) {
      const selectionOptions = {
        ...(forcedConnectionId ? { forcedConnectionId } : {}),
        ...(excludedConnectionIds.size > 0
          ? { excludeConnectionIds: Array.from(excludedConnectionIds) }
          : {}),
      };
      credentials = await getProviderCredentialsWithQuotaPreflight(
        credentialKey,
        null,
        null,
        resolvedModel || null,
        selectionOptions
      );
      if (!credentials) {
        if (lastGeminiPreDispatchResponse) return lastGeminiPreDispatchResponse;
        return errorResponse(HTTP_STATUS.BAD_REQUEST, `No credentials for provider: ${provider}`);
      }
      if (isAllRateLimitedCredentials(credentials)) {
        if (lastGeminiPreDispatchResponse) return lastGeminiPreDispatchResponse;
        return rateLimitedProviderResponse(provider, credentials);
      }
    }

    const synthesize = (attemptCredentials): Promise<Response> =>
      handleAudioSpeech({
        body,
        credentials: attemptCredentials,
        resolvedProvider: providerConfig,
        resolvedModel,
        signal: request.signal,
      });

    // RenderHour runs a billed job on the connection: bind its proxy and refresh an expiring
    // OAuth token before anything is submitted, as the images route does.
    response =
      providerConfig?.format === "renderhour-tts"
        ? await dispatchMediaOnConnection({
            provider: providerConfig.credentialProviderId || provider,
            credentials,
            run: synthesize,
            fail: (status, message) => errorResponse(status, message),
          })
        : await synthesize(credentials);

    const isLocalGeminiPreDispatch =
      response?.status === 429 && getTrustedGeminiPreDispatchResponse(response) !== null;
    const rejectedConnId =
      typeof (credentials as { connectionId?: unknown } | null)?.connectionId === "string"
        ? ((credentials as { connectionId: string }).connectionId as string)
        : null;

    if (
      isLocalGeminiPreDispatch &&
      requiresAuth &&
      !forcedConnectionId &&
      rejectedConnId &&
      !excludedConnectionIds.has(rejectedConnId)
    ) {
      lastGeminiPreDispatchResponse = response;
      excludedConnectionIds.add(rejectedConnId);
      continue;
    }

    break;
  }

  if (!response) {
    return (
      lastGeminiPreDispatchResponse ??
      errorResponse(HTTP_STATUS.BAD_REQUEST, `No credentials for provider: ${provider}`)
    );
  }
  if (response?.ok) {
    await clearRecoveredProviderState(credentials);
    // TTS is billed per input character; attach cost telemetry without
    // touching the audio Content-Type / body (ADD-only headers).
    const characters = typeof body.input === "string" ? body.input.length : 0;
    const costUsd = await calculateModalCost("audio", provider, resolvedModel || body.model, {
      characters,
    });
    response = attachOmniRouteMetaToResponse(response, {
      provider,
      model: resolvedModel || body.model,
      costUsd,
      latencyMs: Date.now() - startTime,
      requestId: generateRequestId(),
    });
  }
  return response;
}

export const POST = postHandler;
