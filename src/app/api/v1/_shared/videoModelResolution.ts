import { getAllCustomModels } from "@/lib/db/models";
import { resolveLocalSyncedEndpointRoute } from "@/lib/providerModels/syncedEndpointRouting";
import { parseVideoModel } from "@omniroute/open-sse/config/videoRegistry.ts";
import { isModelSupportedOnSurface } from "@omniroute/open-sse/services/modelEndpointPolicy.ts";
import { getProviderCredentialsWithQuotaPreflight } from "@/sse/services/auth";
import { isAllRateLimitedCredentials } from "@/app/api/v1/_shared/rateLimit";
import type { RateLimitedCredentials } from "@/app/api/v1/_shared/rateLimit";
import { resolveProxyForConnection } from "@/lib/db/settings";
import { runWithProxyContext } from "@omniroute/open-sse/utils/proxyFetch.ts";

export type VideoModelTarget = {
  provider: string | null;
  model: string | null;
  isCustomModel: boolean;
  /** A synced self-hosted video model: only these connections advertise it. */
  allowedConnectionIds?: string[];
  /** Only disabled hosts advertise the synced model: the request fails closed. */
  blockedByDisabledHost?: true;
  blockedProvider?: string;
};

/**
 * Resolve a `provider/model` string to a video target, checking the built-in
 * video registry first and falling back to custom OpenAI-compatible provider
 * nodes tagged with the "videos" endpoint (mirrors the direct
 * /v1/videos/generations route's custom-model scan). Shared by the direct
 * route and the combo executor so both paths cover the same target set. A model
 * synced on a self-hosted host (vllm, Ollama, ...) with a "videos" endpoint resolves
 * before the custom-model scan, scoped to the hosts that advertise it.
 */
export async function resolveVideoModelTarget(
  modelStr: string | null | undefined
): Promise<VideoModelTarget> {
  const parsed = parseVideoModel(modelStr ?? null);
  if (parsed.provider) {
    return { provider: parsed.provider, model: parsed.model, isCustomModel: false };
  }

  if (!modelStr) {
    return { provider: null, model: null, isCustomModel: false };
  }

  try {
    const syncedRoute = await resolveLocalSyncedEndpointRoute(modelStr, "videos");
    if (syncedRoute?.blockedByDisabledHost) {
      return {
        provider: null,
        model: null,
        isCustomModel: false,
        blockedByDisabledHost: true,
        blockedProvider: syncedRoute.provider,
      };
    }
    if (syncedRoute) {
      return {
        provider: syncedRoute.provider,
        model: syncedRoute.model,
        isCustomModel: true,
        allowedConnectionIds: syncedRoute.connectionIds,
      };
    }

    const customModelsMap = (await getAllCustomModels()) as Record<string, unknown>;
    for (const [providerId, models] of Object.entries(customModelsMap)) {
      if (!Array.isArray(models)) continue;
      for (const model of models as Array<{ id?: string; supportedEndpoints?: unknown }>) {
        if (!model?.id || !Array.isArray(model.supportedEndpoints)) continue;
        if (!model.supportedEndpoints.length) continue;
        const supportedEndpoints = model.supportedEndpoints.filter(
          (endpoint): endpoint is string => typeof endpoint === "string"
        );
        if (
          !isModelSupportedOnSurface(providerId, { id: model.id, supportedEndpoints }, "videos")
        ) {
          continue;
        }
        const fullId = `${providerId}/${model.id}`;
        if (fullId === modelStr) {
          return { provider: providerId, model: model.id, isCustomModel: true };
        }
      }
    }
  } catch {
    // synced-catalog / registry read failure — fall through to "not found"
  }

  return { provider: null, model: null, isCustomModel: false };
}

/**
 * I2V models that accept an omitted prompt (the source image already carries
 * enough context). Mirrors the allow-list the direct route applies before
 * promptRequiredResponse(); kept here so combo targets get identical rules.
 */
export function isVideoPromptOptional(parsed: { provider: string | null; model: string | null }) {
  return (
    (parsed.model === "happyhorse-1.1-i2v" &&
      (parsed.provider === "alibaba" ||
        parsed.provider === "bailian-coding-plan" ||
        parsed.provider === "qwen-cloud-token-plan" ||
        parsed.provider === "qwen-cloud")) ||
    (parsed.provider === "qwen-cloud" && parsed.model === "wan2.7-i2v") ||
    (parsed.provider === "alibaba" &&
      (parsed.model === "wan2.7-i2v-2026-04-25" || parsed.model === "wan2.6-i2v-flash"))
  );
}

/**
 * #6928: best-effort per-connection base-URL override lookup for local no-auth
 * media providers (ComfyUI). Returns null instead of failing when no connection
 * exists — local providers must keep working with zero configuration. Shared
 * by the direct route and the combo executor so a configured ComfyUI base URL
 * is honored the same way regardless of which path dispatched the request.
 */
export async function resolveLocalOverrideCredentials(
  provider: string,
  scope?: { allowedConnections: string[] | null; forcedConnectionId: string | null }
) {
  const localCredentials = await getProviderCredentialsWithQuotaPreflight(
    provider,
    null,
    scope?.allowedConnections ?? null,
    null,
    scope?.forcedConnectionId ? { forcedConnectionId: scope.forcedConnectionId } : {}
  );
  return localCredentials &&
    !isAllRateLimitedCredentials(localCredentials) &&
    !isAllExpiredCredentials(localCredentials)
    ? localCredentials
    : null;
}

export type VideoCredentialScope =
  | { denied: false; forcedConnectionId: string | null; allowedConnections: string[] | null }
  | { denied: true; forcedConnectionId: null; allowedConnections: []; reason: string };

function deniedVideoScope(reason: string): VideoCredentialScope {
  return { denied: true, forcedConnectionId: null, allowedConnections: [], reason };
}

/** Trimmed non-blank ids; null stays null (unrestricted). */
function normalizeConnectionIds(ids: string[] | null | undefined): string[] | null {
  if (!Array.isArray(ids)) return null;
  return ids
    .filter((id): id is string => typeof id === "string")
    .map((id) => id.trim())
    .filter(Boolean);
}

function intersectAllowlists(lists: Array<string[] | null>): string[] | null {
  let scoped: string[] | null = null;
  for (const list of lists) {
    if (list === null) continue;
    scoped = scoped === null ? [...list] : scoped.filter((id) => list.includes(id));
  }
  return scoped;
}

/**
 * The connections a video request may use: the API key's allowlist (where `[]` /
 * blank ids mean unrestricted) ∩ the synced target's hosts ∩ the combo step's
 * allowlist (an explicit `[]` there is a sticky deny-all), narrowed to the step's
 * pinned connection. A denied scope must never reach credential selection.
 */
export function resolveScopedVideoCredentialScope(input: {
  apiKeyAllowedConnections?: string[] | null;
  targetAllowedConnectionIds?: string[] | null;
  stepAllowedConnectionIds?: string[] | null;
  stepConnectionId?: string | null;
}): VideoCredentialScope {
  const apiKeyIds = normalizeConnectionIds(input.apiKeyAllowedConnections);
  const allowed = intersectAllowlists([
    apiKeyIds?.length ? apiKeyIds : null,
    normalizeConnectionIds(input.targetAllowedConnectionIds),
    normalizeConnectionIds(input.stepAllowedConnectionIds),
  ]);
  if (allowed?.length === 0) return deniedVideoScope("No allowed connection for video request");
  const pin = input.stepConnectionId?.trim() || null;
  if (!pin) return { denied: false, forcedConnectionId: null, allowedConnections: allowed };
  if (allowed && !allowed.includes(pin)) {
    return deniedVideoScope("Pinned video connection is not allowed");
  }
  // Both the pin and a single-id allowlist: a disabled pin never fails over to a sibling.
  return { denied: false, forcedConnectionId: pin, allowedConnections: [pin] };
}

export function isAllExpiredCredentials(value: unknown): boolean {
  return (
    !!value &&
    typeof value === "object" &&
    "allExpired" in value &&
    (value as { allExpired?: unknown }).allExpired === true
  );
}

export type VideoCredentialsCheck =
  { ok: true } | { ok: false; status: number; error: string; rateLimited?: RateLimitedCredentials };

/** Missing, all-rate-limited or all-expired credentials never reach the video handler. */
export function validateVideoCredentialsResult(
  provider: string,
  credentials: unknown,
  options?: { custom?: boolean }
): VideoCredentialsCheck {
  if (!credentials) {
    const kind = options?.custom ? "custom video provider" : "video provider";
    return { ok: false, status: 400, error: `No credentials for ${kind}: ${provider}` };
  }
  if (isAllRateLimitedCredentials(credentials)) {
    return {
      ok: false,
      status: 429,
      error: `[${provider}] All accounts rate limited`,
      rateLimited: credentials,
    };
  }
  if (isAllExpiredCredentials(credentials)) {
    const { expiredCount } = credentials as { expiredCount?: unknown };
    const count = typeof expiredCount === "number" && expiredCount > 0 ? expiredCount : 1;
    return {
      ok: false,
      status: 401,
      error: `[${provider}] All ${count} connection(s) authentication expired — please reconnect in the dashboard`,
    };
  }
  return { ok: true };
}

type VideoDispatchResult = { success: false; status: number; error: string };

/**
 * Run a video dispatch inside the selected connection's proxy context (account /
 * provider / global proxy), as the image routes do. No connection: run directly.
 */
export async function dispatchVideoWithConnectionProxy<T>(params: {
  credentials: unknown;
  provider: string;
  apiKeyId?: string | null;
  log: { debug: (tag: string, message: string) => void };
  run: () => Promise<T>;
}): Promise<T | VideoDispatchResult> {
  const { credentials, provider, apiKeyId, log, run } = params;
  const rawId =
    credentials && typeof credentials === "object" && "connectionId" in credentials
      ? (credentials as { connectionId?: unknown }).connectionId
      : null;
  const connectionId = typeof rawId === "string" ? rawId.trim() : "";
  if (!connectionId) return run();
  let proxyInfo: Awaited<ReturnType<typeof resolveProxyForConnection>> | null = null;
  try {
    proxyInfo = await resolveProxyForConnection(connectionId, apiKeyId ?? undefined, provider);
  } catch {
    log.debug("PROXY", `Failed to resolve proxy for video provider: ${provider}`);
  }
  return (runWithProxyContext((proxyInfo?.proxy as never) || null, run) as Promise<T>).catch(
    (err: unknown) => ({
      success: false as const,
      status: (err as { statusCode?: number } | null)?.statusCode || 500,
      error: (err as { message?: string } | null)?.message || "Video generation proxy error",
    })
  );
}
