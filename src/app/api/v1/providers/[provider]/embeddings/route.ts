import { errorResponse, unavailableResponse } from "@omniroute/open-sse/utils/error.ts";
import { HTTP_STATUS } from "@omniroute/open-sse/config/constants.ts";
import { getRegistryEntry } from "@omniroute/open-sse/config/providerRegistry.ts";
import {
  getProviderCredentialsWithQuotaPreflight,
  clearRecoveredProviderState,
} from "@/sse/services/auth";
import { handleEmbedding } from "@omniroute/open-sse/handlers/embeddings.ts";
import { getEmbeddingProvider } from "@omniroute/open-sse/config/embeddingRegistry.ts";
import { ensureCopilotEmbeddingToken } from "@/lib/embeddings/copilotToken";
import { resolveProxyForConnection } from "@/lib/db/settings";
import { runWithProxyContext } from "@omniroute/open-sse/utils/proxyFetch.ts";
import { clearConnectionTimeoutStrikes } from "@omniroute/open-sse/services/combo/connectionTimeoutHealth.ts";
import * as log from "@/sse/utils/logger";
import { enforceApiKeyPolicy } from "@/shared/utils/apiKeyPolicy";
import { v1EmbeddingsSchema } from "@/shared/validation/schemas";
import { isValidationFailure, validateBody } from "@/shared/validation/helpers";
import { generateRequestId } from "@/shared/utils/requestId";

/**
 * Handle CORS preflight
 */
export async function OPTIONS() {
  return new Response(null, {
    headers: {
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "*",
    },
  });
}

type ScopedCredentials = NonNullable<
  Awaited<ReturnType<typeof getProviderCredentialsWithQuotaPreflight>>
>;

/**
 * Select the provider connection within the API key's connection allowlist (the
 * DB stores an unrestricted key as [], so only a non-empty list restricts) and
 * honor per-model lockouts, mirroring createEmbeddingResponse. A scope that
 * matches nothing fails closed instead of falling back to another account.
 */
async function selectScopedEmbeddingCredentials(
  providerId: string,
  rawProvider: string,
  model: string,
  allowedConnections: string[] | null | undefined
): Promise<ScopedCredentials | Response> {
  const credentials = await getProviderCredentialsWithQuotaPreflight(
    providerId,
    null,
    allowedConnections?.length ? allowedConnections : null,
    model.slice(model.indexOf("/") + 1) || null
  );
  if (!credentials) {
    return errorResponse(HTTP_STATUS.BAD_REQUEST, `No credentials for provider: ${rawProvider}`);
  }
  if (credentials.allRateLimited) {
    return unavailableResponse(
      HTTP_STATUS.RATE_LIMITED,
      `[${rawProvider}] All accounts rate limited`,
      credentials.retryAfter,
      credentials.retryAfterHuman
    );
  }
  if ("allExpired" in credentials && credentials.allExpired) {
    return errorResponse(
      HTTP_STATUS.UNAUTHORIZED,
      `[${rawProvider}] All ${credentials.expiredCount || 1} connection(s) authentication expired — please reconnect in the dashboard`
    );
  }
  return credentials;
}

/**
 * Run the upstream call inside the selected connection's pinned proxy context,
 * like createEmbeddingResponse, so the embeddings POST egresses through the same
 * proxy as the connection's token refresh.
 */
async function runWithConnectionProxy<T>(
  connectionId: string | null,
  run: () => Promise<T>
): Promise<T> {
  if (!connectionId) return run();
  let proxyInfo: Awaited<ReturnType<typeof resolveProxyForConnection>> | null = null;
  try {
    proxyInfo = await resolveProxyForConnection(connectionId);
  } catch (err) {
    log.error("EMBED", `Failed to resolve proxy for connection ${connectionId}: ${err}`);
  }
  return (await runWithProxyContext(proxyInfo?.proxy || null, run)) as T;
}

/**
 * POST /v1/providers/{provider}/embeddings
 */
export async function POST(request, { params }) {
  const { provider: rawProvider } = await params;

  const providerEntry = getRegistryEntry(rawProvider);

  if (!providerEntry) {
    return errorResponse(HTTP_STATUS.BAD_REQUEST, `Unknown provider: ${rawProvider}`);
  }

  const providerAlias = providerEntry.alias || providerEntry.id;

  let rawBody;
  try {
    rawBody = await request.json();
  } catch {
    return errorResponse(HTTP_STATUS.BAD_REQUEST, "Invalid JSON body");
  }
  const validation = validateBody(v1EmbeddingsSchema, rawBody);
  if (isValidationFailure(validation)) {
    return errorResponse(HTTP_STATUS.BAD_REQUEST, validation.error.message);
  }
  const body = validation.data;
  // Keep the client's model string for the call log before the provider prefix is added.
  const requestedModel = typeof body.model === "string" ? body.model : null;

  // Add provider prefix if missing
  if (body.model && !body.model.includes("/")) {
    body.model = `${providerAlias}/${body.model}`;
  }

  // Enforce API key policies (model restrictions + budget limits)
  const policy = await enforceApiKeyPolicy(request, body.model);
  if (policy.rejection) return policy.rejection;

  // Validate provider match
  if (body.model) {
    const prefix = body.model.split("/")[0];
    if (prefix !== providerAlias && prefix !== rawProvider && prefix !== providerEntry.id) {
      return errorResponse(
        HTTP_STATUS.BAD_REQUEST,
        `Model "${body.model}" does not belong to provider "${rawProvider}"`
      );
    }
  }

  const selection = await selectScopedEmbeddingCredentials(
    providerEntry.id,
    rawProvider,
    body.model,
    policy.apiKeyInfo?.allowedConnections
  );
  if (selection instanceof Response) return selection;
  const credentials = selection;

  // #10347 — thread the selected connection id so a hard upstream failure cools
  // the account instead of re-hitting it on every request.
  const selectedConnectionId =
    (credentials as { connectionId?: string } | null)?.connectionId ?? null;
  const embeddingCredentials = await ensureCopilotEmbeddingToken(
    getEmbeddingProvider(providerEntry.id),
    providerEntry.id,
    credentials
  );
  const result = await runWithConnectionProxy(selectedConnectionId, () =>
    handleEmbedding({
      body,
      credentials: embeddingCredentials,
      log,
      connectionId: selectedConnectionId,
      requestedModel,
      apiKeyId: policy.apiKeyInfo?.id ?? null,
      apiKeyName: policy.apiKeyInfo?.name ?? null,
      correlationId: generateRequestId(),
    })
  );

  if (result.success) {
    clearConnectionTimeoutStrikes(selectedConnectionId);
    await clearRecoveredProviderState(credentials);
    return new Response(JSON.stringify(result.data), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }

  return new Response(JSON.stringify({ error: result.error }), {
    status: result.status || 500,
    headers: { "Content-Type": "application/json" },
  });
}
