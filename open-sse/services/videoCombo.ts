/**
 * Video Combo Strategy Execution
 *
 * Mirrors imageCombo for /v1/videos/generations: expands combo targets via
 * resolveComboTargets(), filters to video-capable targets (built-in registry
 * models plus custom OpenAI-compatible provider nodes tagged with the
 * "videos" endpoint — same coverage as the direct route), runs each through
 * handleVideoGeneration() in priority order, and returns the first success or
 * the last failure.
 *
 * Terminal-vs-retryable classification matches the image strategy: 400/401/403
 * stop the walk (a bad model or a banned key will not get better on the next
 * target), everything else advances. A missing prompt against a
 * prompt-required target is an exception to that rule: it is per-target (some
 * combo targets may be prompt-optional I2V models), so it is treated as a
 * retryable skip rather than a terminal failure.
 */
import { getComboByName, getCombos } from "@/lib/db/combos";
import { resolveComboTargets } from "@omniroute/open-sse/services/combo.ts";
import { getVideoProvider } from "@omniroute/open-sse/config/videoRegistry.ts";
import { resolveVideoCredentialProvider } from "@omniroute/open-sse/handlers/videoGeneration/googleFlow.ts";
import {
  getProviderCredentialsWithQuotaPreflight,
  clearRecoveredProviderState,
} from "@/sse/services/auth";
import { runWithCallLogApiKeyContext } from "@/lib/usage/callLogApiKeyContext";
import { handleVideoGeneration } from "@omniroute/open-sse/handlers/videoGeneration.ts";
import {
  isMediaGenerationFailure,
  promptRequiredResponse,
  successfulMediaGenerationResponse,
} from "@/app/api/v1/_shared/mediaGenerationRoute";
import type { MediaGenerationResultLike } from "@/app/api/v1/_shared/mediaGenerationRoute";
import {
  dispatchVideoWithConnectionProxy,
  isVideoPromptOptional,
  resolveLocalOverrideCredentials,
  resolveScopedVideoCredentialScope,
  resolveVideoModelTarget,
  validateVideoCredentialsResult,
} from "@/app/api/v1/_shared/videoModelResolution";
import type { VideoModelTarget } from "@/app/api/v1/_shared/videoModelResolution";
import { toJsonErrorPayload } from "@/shared/utils/upstreamError";
import { HTTP_STATUS } from "@omniroute/open-sse/config/constants.ts";
import { errorResponse } from "@omniroute/open-sse/utils/error.ts";
import * as logger from "@/sse/utils/logger";

type VideoTargetCredentials = {
  credentials: unknown;
  failure: { status: number; error: string } | null;
};

/**
 * Credentials for one combo target inside its (non-denied) scope. Built-in providers
 * select from their own pool, synced/custom models on the "videos" surface; local
 * providers (authType "none") carry no credential by default, but a configured
 * per-connection override (e.g. a ComfyUI base URL) is still honored, exactly as
 * the direct route treats them.
 */
async function resolveVideoTargetCredentials(
  targetProvider: string,
  resolved: VideoModelTarget,
  scope: { allowedConnections: string[] | null; forcedConnectionId: string | null }
): Promise<VideoTargetCredentials> {
  const providerConfig = getVideoProvider(targetProvider);
  const builtIn = Boolean(providerConfig && providerConfig.authType !== "none");
  if (!builtIn && !resolved.isCustomModel) {
    const local = providerConfig?.authType === "none";
    return {
      credentials: local ? await resolveLocalOverrideCredentials(targetProvider, scope) : null,
      failure: null,
    };
  }
  const forced = scope.forcedConnectionId ? { forcedConnectionId: scope.forcedConnectionId } : {};
  let credentials: unknown;
  try {
    credentials = builtIn
      ? await getProviderCredentialsWithQuotaPreflight(
          resolveVideoCredentialProvider(targetProvider),
          null,
          scope.allowedConnections,
          null,
          forced
        )
      : await getProviderCredentialsWithQuotaPreflight(
          targetProvider,
          null,
          scope.allowedConnections,
          resolved.model,
          { ...forced, surface: "videos" }
        );
  } catch {
    const error = `Failed to resolve credentials for ${targetProvider}`;
    return { credentials: null, failure: { status: 502, error } };
  }
  const check = validateVideoCredentialsResult(targetProvider, credentials, { custom: !builtIn });
  return {
    credentials,
    failure: "error" in check ? { status: check.status, error: check.error } : null,
  };
}

/**
 * Execute a full combo strategy for a video generation request.
 */
export async function executeVideoCombo(
  comboName: string,
  body: Record<string, unknown>,
  auth: {
    request: Request;
    policy: {
      apiKeyInfo?: { id?: string; name?: string; allowedConnections?: string[] | null } | null;
    };
  },
  startTime: number,
  log: typeof logger
): Promise<Response> {
  const combo = await getComboByName(comboName);
  if (!combo) {
    return errorResponse(HTTP_STATUS.BAD_REQUEST, `Combo not found: ${comboName}`);
  }

  const allCombos = await getCombos();
  const targets = resolveComboTargets(combo as never, allCombos as never);
  if (!targets || targets.length === 0) {
    return errorResponse(HTTP_STATUS.BAD_REQUEST, `Combo "${comboName}" has no usable targets`);
  }

  // Resolve every target once — built-in registry first, then custom
  // OpenAI-compatible provider nodes tagged with the "videos" endpoint —
  // and filter to video-capable ones. Resolving up front (rather than in the
  // execution loop below) lets prompt validation run against the real
  // expanded target set instead of the unresolved combo name.
  // A target synced only on disabled hosts is skipped; if no target is left the combo
  // fails closed with that reason instead of falling back to a keyless default.
  const videoTargets: Array<{
    modelStr: string;
    resolved: VideoModelTarget;
    connectionId: string | null;
    allowedConnectionIds: string[] | null;
  }> = [];
  let disabledProviderError: string | null = null;
  for (const t of targets) {
    if (!t.modelStr) continue;
    const resolved = await resolveVideoModelTarget(t.modelStr);
    if (resolved.blockedByDisabledHost) {
      disabledProviderError = `No active connection for video provider: ${resolved.blockedProvider}`;
    } else if (resolved.provider) {
      videoTargets.push({
        modelStr: t.modelStr,
        resolved,
        connectionId: t.connectionId ?? null,
        allowedConnectionIds: Array.isArray(t.allowedConnectionIds) ? t.allowedConnectionIds : null,
      });
    }
  }

  if (videoTargets.length === 0) {
    return errorResponse(
      HTTP_STATUS.BAD_REQUEST,
      disabledProviderError || `No video-capable targets in combo "${comboName}"`
    );
  }

  let lastError: { status: number; error: string } | null = null;
  let fallbackCount = 0;

  const apiKeyInfo = auth.policy?.apiKeyInfo;
  for (const { modelStr, resolved, connectionId, allowedConnectionIds } of videoTargets) {
    const { provider: targetProvider, model: targetModel, isCustomModel } = resolved;
    if (!targetProvider) {
      lastError = { status: 400, error: `Invalid video model: ${modelStr}` };
      fallbackCount += 1;
      continue;
    }

    // Prompt requirements are per-target: some combo targets (I2V models) are
    // prompt-optional and others are not, so a missing prompt only rules out
    // this target rather than the whole combo.
    if (!isVideoPromptOptional(resolved)) {
      const promptError = promptRequiredResponse(body);
      if (promptError) {
        lastError = { status: 400, error: `[${targetProvider}] Prompt is required` };
        fallbackCount += 1;
        continue;
      }
    }

    // The step only reaches connections its API key, synced hosts and step allowlist all
    // permit (narrowed to its pinned connection); a denied scope never selects credentials.
    const scope = resolveScopedVideoCredentialScope({
      apiKeyAllowedConnections: apiKeyInfo?.allowedConnections,
      targetAllowedConnectionIds: resolved.allowedConnectionIds,
      stepAllowedConnectionIds: allowedConnectionIds,
      stepConnectionId: connectionId,
    });
    if (scope.denied) {
      lastError = { status: 400, error: `[${targetProvider}] ${scope.reason}` };
      fallbackCount += 1;
      continue;
    }

    const { credentials, failure } = await resolveVideoTargetCredentials(
      targetProvider,
      resolved,
      scope
    );
    if (failure) {
      lastError = failure;
      fallbackCount += 1;
      continue;
    }

    // A provider alias (`ollama/x` for ollama-local) must reach upstream as the bare id.
    const dispatchModel =
      isCustomModel && targetModel ? `${targetProvider}/${targetModel}` : modelStr;
    const result: MediaGenerationResultLike = await runWithCallLogApiKeyContext(
      { apiKeyId: apiKeyInfo?.id ?? null, apiKeyName: apiKeyInfo?.name ?? null },
      () =>
        dispatchVideoWithConnectionProxy({
          credentials,
          provider: targetProvider,
          apiKeyId: apiKeyInfo?.id ?? null,
          log,
          run: () =>
            handleVideoGeneration({
              body: { ...body, model: dispatchModel },
              credentials,
              log,
              ...(isCustomModel && { resolvedProvider: targetProvider }),
            }),
        })
    );

    if (!isMediaGenerationFailure(result)) {
      await clearRecoveredProviderState(credentials);
      return successfulMediaGenerationResponse({
        result: { data: result.data },
        billingMode: "video",
        provider: targetProvider,
        model: modelStr,
        startTime,
        duration: body.duration,
        strategy: "priority",
        fallbackAttempts: fallbackCount,
      });
    }

    const status = (result as { status?: number }).status || 500;
    const error =
      typeof (result as { error?: unknown }).error === "string"
        ? (result as { error: string }).error
        : "Video generation failed";

    if (status === 400 || status === 401 || status === 403) {
      return errorResponse(status, `[${targetProvider}] ${error}`);
    }

    lastError = { status, error: `[${targetProvider}] ${error}` };
    fallbackCount += 1;
  }

  const errorPayload = toJsonErrorPayload(
    lastError?.error || "All combo targets failed",
    "Video combo targets all failed"
  );
  return new Response(JSON.stringify(errorPayload), {
    status: lastError?.status || 502,
    headers: { "Content-Type": "application/json" },
  });
}
