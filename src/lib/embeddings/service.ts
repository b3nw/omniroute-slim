import { handleEmbedding } from "@omniroute/open-sse/handlers/embeddings.ts";
import {
  parseEmbeddingModel,
  getEmbeddingProvider,
  buildDynamicEmbeddingProvider,
  EMBEDDING_PROVIDERS,
  type EmbeddingProviderNodeRow,
  type EmbeddingProvider,
} from "@omniroute/open-sse/config/embeddingRegistry.ts";
import { errorResponse, unavailableResponse } from "@omniroute/open-sse/utils/error.ts";
import { HTTP_STATUS } from "@omniroute/open-sse/config/constants.ts";
import * as log from "@/sse/utils/logger";
import { toJsonErrorPayload } from "@/shared/utils/upstreamError";
import { getProviderCredentials, clearRecoveredProviderState } from "@/sse/services/auth";
import { getCachedProviderNodes, getCachedSettings } from "@/lib/db/readCache";
import { getComboByName, getCombos } from "@/lib/db/combos";
import { resolveProxyForConnection } from "@/lib/db/settings";
import { runWithProxyContext } from "@omniroute/open-sse/utils/proxyFetch.ts";
import { handleComboChat } from "@omniroute/open-sse/services/combo.ts";
import {
  propagateComboTargetTimeoutDisarm,
  recordComboTargetSelectedConnection,
} from "@omniroute/open-sse/services/combo/comboAbortReasons.ts";
import { clearConnectionTimeoutStrikes } from "@omniroute/open-sse/services/combo/connectionTimeoutHealth.ts";
import { resolveBareModelToConnectionDefault } from "@omniroute/open-sse/services/model.ts";
import { findEmbeddingComboDimensionConflict } from "./familyGuard";
import {
  formatMissingEmbeddingCredentialsError,
  formatUnknownEmbeddingProviderError,
} from "./errors";
import { isPrivateHost, isCloudMetadataHost } from "@/shared/network/outboundUrlGuard";
import { calculateCost } from "@/lib/usage/costCalculator";
import { recordCost } from "@/domain/costRules";
import { recordTokenUsage } from "@omniroute/open-sse/services/tokenLimitCounter.ts";
import {
  isGeminiPreDispatchRateLimitCode,
  markTrustedGeminiPreDispatchResponse,
  type GeminiPreDispatchErrorCode,
  type GeminiQuotaBucket,
} from "@omniroute/open-sse/services/geminiRateLimitTracker.ts";
import { attachOmniRouteMetaHeaders } from "@/domain/omnirouteResponseMeta";
import { generateRequestId } from "@/shared/utils/requestId";
import {
  buildSyncedEndpointProviderConfig,
  hasConfiguredLocalProviderConnections,
  resolveLocalSyncedEndpointRoute,
} from "@/lib/providerModels/syncedEndpointRouting";
import {
  recordEmbeddingFailureUsage,
  recordEmbeddingRejection,
  recordEmbeddingSuccessUsage,
  withCorrelationIdHeader,
  type EmbeddingComboInfo,
  type EmbeddingRequestContext,
} from "./attribution";
import { ensureCopilotEmbeddingToken } from "./copilotToken";

export type ValidatedEmbeddingBody = Record<string, unknown> & { model: string };
type ProviderCredentialsResult = Awaited<ReturnType<typeof getProviderCredentials>>;

// #6925: a private/LAN host (RFC1918 10/8, 192.168/16, 172.16/12, CGNAT 100.64/10,
// loopback, .local/.internal, ULA/link-local IPv6) is treated as a trusted no-auth
// local embedding provider — mirrors the outbound-URL guard's private-host
// classification instead of the old hand-rolled localhost/127.0.0.1/172.16-31-only
// regex, which excluded common LAN ranges (10.x, 192.168.x) and forced them through
// the apikey/bearer fallback even when no credentials exist. Cloud-metadata hosts
// (169.254.169.254 etc.) are never treated as no-auth local providers.
function isNoAuthLocalEmbeddingHost(hostname: string): boolean {
  return isPrivateHost(hostname) && !isCloudMetadataHost(hostname);
}

function normalizeConnectionId(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function normalizeAllowedConnectionIds(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const ids = value.map(normalizeConnectionId).filter((id): id is string => id !== null);
  return ids.length > 0 ? ids : null;
}

/** Connection scope of one attempt: null allowlist = unrestricted; `denied` = matches nothing. */
type ConnectionScope = {
  denied: boolean;
  allowedConnections: string[] | null;
  connectionId: string | null;
};

type ConnectionScopeInput = {
  baseDenied?: boolean;
  baseAllowed: unknown;
  /** A combo attempt's `[]` is an already-intersected deny-all, not "unrestricted". */
  treatEmptyBaseAsDenied?: boolean;
  stepAllowed?: unknown;
  baseConnectionId?: unknown;
  targetConnectionId?: unknown;
};

const deniedConnectionScope = (): ConnectionScope => ({
  denied: true,
  allowedConnections: [],
  connectionId: null,
});

function isExplicitDenyAll(input: ConnectionScopeInput): boolean {
  return (
    input.baseDenied === true ||
    (input.treatEmptyBaseAsDenied === true &&
      Array.isArray(input.baseAllowed) &&
      input.baseAllowed.length === 0)
  );
}

function intersectAllowlists(first: string[] | null, second: string[] | null): string[] | null {
  if (first && second) return first.filter((id) => second.includes(id));
  return first ?? second;
}

/** The effective pin, or undefined when the pins conflict or fall outside the allowlist. */
function resolveScopedPin(
  basePin: string | null,
  targetPin: string | null,
  allowed: string[] | null
): string | null | undefined {
  if (basePin && targetPin && basePin !== targetPin) return undefined;
  const pin = targetPin ?? basePin;
  if (pin && allowed && !allowed.includes(pin)) return undefined;
  return pin;
}

/**
 * Narrow a caller's connection scope by a combo step's or synced route's scope.
 * Deny-all is sticky: a disjoint intersection, conflicting pins, or a pin outside
 * the allowlist can never decay back into "unrestricted" on a later merge.
 */
function mergeAllowedConnectionScopes(input: ConnectionScopeInput): ConnectionScope {
  if (isExplicitDenyAll(input)) return deniedConnectionScope();
  const allowedConnections = intersectAllowlists(
    normalizeAllowedConnectionIds(input.baseAllowed),
    normalizeAllowedConnectionIds(input.stepAllowed)
  );
  if (allowedConnections?.length === 0) return deniedConnectionScope();
  const connectionId = resolveScopedPin(
    normalizeConnectionId(input.baseConnectionId),
    normalizeConnectionId(input.targetConnectionId),
    allowedConnections
  );
  if (connectionId === undefined) return deniedConnectionScope();
  return { denied: false, allowedConnections, connectionId };
}

/**
 * Inject a combo's configured `dimensions` into an embedding body the client
 * left unset. Upstream embedding APIs require a positive integer, so the
 * stored value (persisted as a string) is converted and invalid values ignored.
 */
export function applyComboDimensions<T extends Record<string, unknown>>(
  body: T,
  combo: Record<string, unknown>
): T {
  if (body.dimensions !== undefined) return body;
  if (combo.dimensions === undefined || combo.dimensions === null) return body;
  const parsed = Number(combo.dimensions);
  if (!Number.isInteger(parsed) || parsed <= 0) return body;
  return { ...body, dimensions: parsed };
}

/**
 * Record a successful embedding in the spend, token-limit, and usage-history
 * ledgers, as chat does — otherwise embeddings bypass budgets and accounting.
 * Fire-and-forget: accounting failures never break the response.
 */
function recordEmbeddingUsage(entry: {
  provider: string;
  model: string | null | undefined;
  usage: Record<string, number> | null;
  costUsd: number;
  startTime: number;
  connectionId: string | null;
  apiKeyId: string | null;
  apiKeyName: string | null;
  comboStrategy: string | null;
  endpoint: string;
  requestUnits?: number;
}): void {
  const { provider, model, usage, costUsd, apiKeyId } = entry;
  if (apiKeyId) {
    try {
      if (costUsd > 0) recordCost(apiKeyId, costUsd);
      const tokens = usage?.total_tokens ?? usage?.prompt_tokens ?? 0;
      if (tokens > 0) recordTokenUsage(apiKeyId, provider || "unknown", model || "unknown", tokens);
    } catch (err) {
      log.warn("EMBED", `Failed to record embedding spend: ${(err as Error)?.message}`);
    }
  }
  recordEmbeddingSuccessUsage(entry);
}

/** The parts of a combo dispatch target an embedding attempt needs for routing and attribution. */
type EmbeddingComboTarget = {
  connectionId?: string | null;
  stepId?: string | null;
  executionKey?: string | null;
  allowedConnectionIds?: string[] | null;
  effectiveComboStrategy?: string | null;
  modelAbortSignal?: AbortSignal | null;
  modelPinned?: boolean;
};

function combineAbortSignals(
  ...candidates: Array<AbortSignal | null | undefined>
): AbortSignal | null {
  const signals = candidates.filter((s): s is AbortSignal => Boolean(s));
  if (signals.length <= 1) return signals[0] ?? null;
  const merged = AbortSignal.any(signals);
  // Keep the combo target's startup-timeout disarmer and selected-connection record
  // reachable from the merged signal handleEmbedding actually receives.
  propagateComboTargetTimeoutDisarm(merged, ...signals);
  return merged;
}

/**
 * A client abort, hedge cancellation or combo timeout: 499 without failure usage, so
 * combo.ts stops instead of locking out / cooling a healthy target.
 */
function abortedEmbeddingResponse(
  ctx: EmbeddingRequestContext,
  options: EmbeddingHandlerOptions,
  baseHeaders?: Headers
): Response {
  const headers = baseHeaders ?? new Headers();
  headers.set("Content-Type", "application/json");
  if (!options.isCombo) headers.set("X-Correlation-Id", ctx.correlationId);
  return new Response(JSON.stringify(toJsonErrorPayload("Request aborted", "Request aborted")), {
    status: 499,
    headers,
  });
}

function isAborted(signal: AbortSignal | null | undefined): boolean {
  return Boolean(signal?.aborted);
}

/** One dispatched embedding attempt, for its failure usage row. */
type EmbeddingAttempt = {
  provider: string;
  model: string | null | undefined;
  startTime: number;
  connectionId: string | null;
  comboStrategy: string | null;
};

/**
 * Failed handleEmbedding result → client response. Upstream hard-failure cooldown
 * (#10347) is owned by handleEmbedding, which knows whether the status came from the
 * provider; local rejections (e.g. a quota-share 429) must not cool a healthy connection.
 * A 499 abort skips the failure usage row.
 */
function embeddingFailureResponse(
  result: { status: number; error?: unknown },
  attempt: EmbeddingAttempt,
  ctx: EmbeddingRequestContext,
  options: EmbeddingHandlerOptions,
  responseHeaders: Headers
): Response {
  const { status } = result;
  if (status === 499) return abortedEmbeddingResponse(ctx, options, responseHeaders);
  recordEmbeddingFailureUsage({
    ...attempt,
    status,
    apiKeyId: options.apiKeyId || null,
    apiKeyName: options.apiKeyName || null,
    endpoint: ctx.endpoint,
  });
  responseHeaders.set("Content-Type", "application/json");
  const errorPayload = toJsonErrorPayload(result.error, "Embedding provider error");
  return new Response(JSON.stringify(errorPayload), { status, headers: responseHeaders });
}

/** A combo 499 stop already logged its attempt row; it is not a rejected request. */
function finishEmbeddingCombo(
  comboResponse: Response,
  options: EmbeddingHandlerOptions,
  ctx: EmbeddingRequestContext,
  combo: EmbeddingComboInfo
): Response | Promise<Response> {
  if (comboResponse.ok || comboResponse.status === 499) {
    return withCorrelationIdHeader(comboResponse, ctx.correlationId);
  }
  return recordEmbeddingRejection(comboResponse, options, ctx, { combo });
}

/** Options for one combo target attempt: the client's identity plus the target's pins. */
function buildComboTargetOptions(
  options: EmbeddingHandlerOptions,
  combo: EmbeddingComboInfo,
  target: EmbeddingComboTarget | undefined,
  ctx: EmbeddingRequestContext
): EmbeddingHandlerOptions {
  const t: EmbeddingComboTarget = target ?? {};
  const scope = mergeAllowedConnectionScopes({
    baseDenied: options.connectionScopeDenied,
    baseAllowed: options.allowedConnections,
    treatEmptyBaseAsDenied: Boolean(options.isCombo),
    stepAllowed: t.allowedConnectionIds,
    baseConnectionId: options.connectionId,
    targetConnectionId: t.connectionId,
  });
  return {
    ...options,
    requestedModel: ctx.requestedModel,
    isCombo: true,
    comboName: combo.name,
    comboStrategy: t.effectiveComboStrategy ?? combo.strategy,
    comboStepId: t.stepId ?? null,
    comboExecutionKey: t.executionKey || t.stepId || null,
    modelPinned: Boolean(t.modelPinned),
    correlationId: ctx.correlationId,
    connectionScopeDenied: scope.denied,
    connectionId: scope.connectionId,
    allowedConnections: scope.allowedConnections,
    // Abort the upstream fetch when the combo target times out or loses a hedged race,
    // not only when the client request is aborted.
    signal: combineAbortSignals(options.signal, t.modelAbortSignal),
  };
}

export interface EmbeddingHandlerOptions {
  clientRawRequest?: {
    endpoint: string;
    body: Record<string, unknown>;
    headers: Record<string, string>;
  } | null;
  apiKeyId?: string | null;
  apiKeyName?: string | null;
  connectionId?: string | null;
  /** API-key connection allowlist (policy.apiKeyInfo.allowedConnections). */
  allowedConnections?: string[] | null;
  /** Set on combo attempts whose merged connection scope matches nothing (fail closed). */
  connectionScopeDenied?: boolean;
  resolvedProvider?: EmbeddingProvider | null;
  resolvedModel?: string | null;
  /** Aborts the upstream embedding fetch (e.g. dashboard model-test timeout). */
  signal?: AbortSignal | null;
  /** Model the client asked for (combo name / bare alias); preserved across combo dispatch. */
  requestedModel?: string | null;
  /** Set on combo target attempts; the outer combo owns X-Correlation-Id and rejections. */
  isCombo?: boolean;
  comboName?: string | null;
  comboStrategy?: string | null;
  comboStepId?: string | null;
  comboExecutionKey?: string | null;
  /** Shared by every attempt of one client request (call_logs failover grouping). */
  correlationId?: string | null;
  modelPinned?: boolean;
  sourceFormat?: string | null;
}

/** Dispatch an embedding combo, threading the client's request identity into every target. */
async function runEmbeddingCombo(
  body: ValidatedEmbeddingBody,
  combo: Record<string, unknown>,
  options: EmbeddingHandlerOptions,
  ctx: EmbeddingRequestContext
): Promise<Response> {
  const comboInfo: EmbeddingComboInfo = {
    name: typeof combo.name === "string" ? combo.name : body.model,
    strategy: typeof combo.strategy === "string" ? combo.strategy : null,
  };
  let allCombos: Awaited<ReturnType<typeof getCombos>> = [];
  try {
    allCombos = await getCombos();
  } catch {}

  // Guard: an embedding combo whose targets span multiple vector
  // dimensions would corrupt any vector store on failover (vectors from
  // different models are not comparable). The generic combo engine has no
  // notion of embedding families, so reject loudly here before dispatch.
  // See _tasks/features-v3.8.12/01-embeddings-combo-family-guard.plan.md.
  // A pinned `dimensions` (the client's, else the combo's) is what every target is asked
  // for, so the guard compares that effective size instead of the registry default.
  const pinnedDimensions = Number(body.dimensions ?? combo.dimensions);
  const dimConflict = findEmbeddingComboDimensionConflict(
    combo as any,
    allCombos as any,
    Number.isFinite(pinnedDimensions) ? pinnedDimensions : undefined
  );
  if (dimConflict.conflict) {
    const rejection = errorResponse(
      HTTP_STATUS.BAD_REQUEST,
      `Embedding combo "${body.model}" mixes models with incompatible vector ` +
        `dimensions (${dimConflict.distinct.join(", ")}). Failover between them ` +
        `would corrupt your vector store — use a single embedding dimension per combo.`
    );
    return recordEmbeddingRejection(rejection, options, ctx, { combo: comboInfo });
  }

  let settings: Record<string, unknown> = {};
  try {
    settings = await getCachedSettings();
  } catch {}

  // Inject the combo's configured dimensions into the request body so that
  // every upstream embedding call within this combo receives the same
  // dimensions override. The client's own dimensions value takes precedence
  // if already set. Ported from decolua/9router#1530.
  const bodyWithDimensions = applyComboDimensions(body, combo);

  const comboResponse = await handleComboChat({
    body: bodyWithDimensions,
    combo: combo as any,
    handleSingleModel: (reqBody, targetModelStr, target?: EmbeddingComboTarget) => {
      const targetOptions = buildComboTargetOptions(options, comboInfo, target, ctx);
      // A step whose scope matches no connection fails closed before any dispatch,
      // so the combo falls over to the next step instead of widening the scope.
      if (targetOptions.connectionScopeDenied) {
        return Promise.resolve(
          errorResponse(HTTP_STATUS.BAD_REQUEST, "No matching connection for embedding request")
        );
      }
      return createEmbeddingResponse({ ...reqBody, model: targetModelStr }, targetOptions);
    },
    isModelAvailable: undefined,
    log,
    settings,
    allCombos: allCombos as any,
    relayOptions: undefined,
    signal: options.signal ?? undefined,
    apiKeyAllowedConnections: options.connectionScopeDenied
      ? []
      : normalizeAllowedConnectionIds(options.allowedConnections),
    endpointPath: ctx.endpoint,
    requestHeaders: options.clientRawRequest?.headers ?? null,
  });
  return finishEmbeddingCombo(comboResponse, options, ctx, comboInfo);
}

type EmbeddingProviderNodes = {
  /** provider_nodes able to serve embeddings (chat/responses/embeddings with prefix + baseUrl). */
  validProviderNodes: EmbeddingProviderNodeRow[];
  /** The private/LAN subset, as keyless dynamic providers. */
  dynamicProviders: EmbeddingProvider[];
  dynamicProviderNodeIds: Map<string, string>;
};

const EMBEDDING_NODE_API_TYPES = ["chat", "responses", "embeddings"];

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

async function loadEmbeddingProviderNodes(): Promise<EmbeddingProviderNodes> {
  const nodes: EmbeddingProviderNodes = {
    validProviderNodes: [],
    dynamicProviders: [],
    dynamicProviderNodeIds: new Map(),
  };
  try {
    const rows = (await getCachedProviderNodes()) as unknown as EmbeddingProviderNodeRow[];
    nodes.validProviderNodes = (Array.isArray(rows) ? rows : []).filter(
      (n) =>
        EMBEDDING_NODE_API_TYPES.includes(n.apiType || "") &&
        isNonEmptyString(n.baseUrl) &&
        isNonEmptyString(n.prefix)
    );
  } catch (err) {
    log.error("EMBED", `Failed to load provider_nodes for embeddings: ${err}`);
  }
  for (const n of nodes.validProviderNodes) {
    try {
      if (!isNoAuthLocalEmbeddingHost(new URL(n.baseUrl).hostname)) continue;
      const dynamicProvider = buildDynamicEmbeddingProvider(n);
      if (n.id) nodes.dynamicProviderNodeIds.set(dynamicProvider.id, n.id);
      nodes.dynamicProviders.push(dynamicProvider);
    } catch (err) {
      log.error("EMBED", `Skipping invalid provider_node ${n.prefix}: ${err}`);
    }
  }
  return nodes;
}

/**
 * The configured provider_node whose prefix owns `model`. Canonical registry ids
 * stay with the registry, and a model alias that re-targets another provider
 * (google/gemini-embedding-2 -> gemini) keeps that resolution. Only the deferred
 * "ollama" -> "ollama-local" alias yields to the node; built-in aliases (jina,
 * voyage, lm-studio) are never hijacked by a same-prefix node.
 */
function findOwningProviderNode(
  model: string,
  nodes: EmbeddingProviderNodeRow[],
  parsedProvider: string | null
): EmbeddingProviderNodeRow | null {
  if (!parsedProvider) return null;
  const owner = nodes.find(
    (n) =>
      !Object.prototype.hasOwnProperty.call(EMBEDDING_PROVIDERS, n.prefix) &&
      model.startsWith(`${n.prefix}/`) &&
      model.length > n.prefix.length + 1 &&
      (parsedProvider === n.prefix || (n.prefix === "ollama" && parsedProvider === "ollama-local"))
  );
  return owner ?? null;
}

function parseEmbeddingTarget(
  body: ValidatedEmbeddingBody,
  options: EmbeddingHandlerOptions,
  nodes: EmbeddingProviderNodes
): { provider: string | null; model: string | null; ownerNode: EmbeddingProviderNodeRow | null } {
  if (options.resolvedProvider) {
    const model = options.resolvedModel ?? body.model;
    return { provider: options.resolvedProvider.id, model, ownerNode: null };
  }
  const parsed = parseEmbeddingModel(body.model, nodes.dynamicProviders);
  const ownerNode = findOwningProviderNode(body.model, nodes.validProviderNodes, parsed.provider);
  // A remote node is not a dynamic provider, so the registry aliased its prefix away.
  if (ownerNode && !nodes.dynamicProviders.some((dp) => dp.id === ownerNode.prefix)) {
    const model = body.model.slice(ownerNode.prefix.length + 1);
    return { provider: ownerNode.prefix, model, ownerNode };
  }
  return { ...parsed, ownerNode };
}

export async function createEmbeddingResponse(
  body: ValidatedEmbeddingBody,
  options: EmbeddingHandlerOptions = {}
): Promise<Response> {
  const modelStr = body.model;
  const startTime = Date.now();
  const ctx: EmbeddingRequestContext = {
    requestedModel: options.requestedModel ?? modelStr,
    correlationId: options.correlationId ?? generateRequestId(),
    endpoint: options.clientRawRequest?.endpoint || "/v1/embeddings",
    startTime,
  };
  if (isAborted(options.signal)) return abortedEmbeddingResponse(ctx, options);

  if (!modelStr.includes("/")) {
    try {
      const combo = await getComboByName(modelStr);
      if (combo) return runEmbeddingCombo(body, combo, options, ctx);
    } catch (err) {
      log.error("EMBED", `Combo resolution failed for ${modelStr}: ${err}`);
    }
  }
  const embeddingNodes = await loadEmbeddingProviderNodes();
  const { dynamicProviders, dynamicProviderNodeIds } = embeddingNodes;
  const parsedModel = parseEmbeddingTarget(body, options, embeddingNodes);
  let { provider, model: resolvedModel } = parsedModel;
  const { ownerNode } = parsedModel;
  // #11088: a bare local-model request routes through the connection that
  // advertises the requested endpoint — only when no explicit resolvedProvider
  // or configured provider_node already owns the request (a coexisting
  // ollama-local synced catalog must not hijack an "ollama"-prefixed node).
  const syncedEndpointRoute =
    options.resolvedProvider || ownerNode
      ? null
      : await resolveLocalSyncedEndpointRoute(body.model, "embeddings");
  if (syncedEndpointRoute) {
    provider = syncedEndpointRoute.provider;
    resolvedModel = syncedEndpointRoute.model;
  }
  // A pre-dispatch rejection of a real client request gets one rejected-usage row here;
  // combo targets defer to the outer combo, which records a single terminal row.
  const rejectBeforeDispatch = (response: Response): Response | Promise<Response> => {
    if (options.isCombo) return response;
    if (!options.clientRawRequest) return withCorrelationIdHeader(response, ctx.correlationId);
    return recordEmbeddingRejection(response, options, ctx, { provider: provider || "-" });
  };
  if (!provider) {
    return rejectBeforeDispatch(
      errorResponse(
        HTTP_STATUS.BAD_REQUEST,
        `Invalid embedding model: ${body.model}. Use format: provider/model`
      )
    );
  }
  if (syncedEndpointRoute?.blockedByDisabledHost) {
    return rejectBeforeDispatch(
      errorResponse(
        HTTP_STATUS.BAD_REQUEST,
        `No active connection for embedding provider: ${provider}`
      )
    );
  }

  // Credential selection scope: the API key's connection allowlist (narrowed to
  // the synced route's advertising connections when present), the explicitly
  // pinned connection (dashboard model test / combo target), and the requested
  // model so per-model lockouts are honored. A scope that matches nothing fails
  // closed here — it must never fall back to an unrestricted or anonymous dispatch.
  const routeScope = mergeAllowedConnectionScopes({
    baseDenied: options.connectionScopeDenied,
    baseAllowed: options.allowedConnections,
    treatEmptyBaseAsDenied: Boolean(options.isCombo),
    stepAllowed: syncedEndpointRoute?.connectionIds,
    baseConnectionId: options.connectionId,
  });
  if (routeScope.denied) {
    return rejectBeforeDispatch(
      errorResponse(HTTP_STATUS.BAD_REQUEST, "No matching connection for embedding request")
    );
  }
  const allowedConnections = routeScope.allowedConnections;
  const credentialSelectionOptions = {
    forcedConnectionId: routeScope.connectionId ?? undefined,
    surface: "embeddings" as const,
  };

  let credentials: ProviderCredentialsResult | null = null;
  let providerConfig: EmbeddingProvider | null =
    options.resolvedProvider ||
    dynamicProviders.find((dp) => dp.id === provider) ||
    // getEmbeddingProvider("ollama") follows the alias to ollama-local; a node-owned
    // prefix must reach the provider_node resolution below instead.
    (ownerNode ? null : getEmbeddingProvider(provider)) ||
    null;
  let credentialsProviderId = dynamicProviderNodeIds.get(provider) || provider;
  // Private/LAN provider node (keyless) — its configured connections may still
  // carry a pinned proxy and connection id even when the request is unrestricted.
  let isLocalProviderNode = !options.resolvedProvider && dynamicProviderNodeIds.has(provider);

  if (syncedEndpointRoute) {
    credentials = await getProviderCredentials(
      provider,
      null,
      allowedConnections,
      syncedEndpointRoute.model,
      credentialSelectionOptions
    );
    if (!credentials) {
      return rejectBeforeDispatch(
        errorResponse(HTTP_STATUS.BAD_REQUEST, `No credentials for embedding provider: ${provider}`)
      );
    }
    if ("allRateLimited" in credentials && credentials.allRateLimited) {
      return rejectBeforeDispatch(
        unavailableResponse(
          HTTP_STATUS.RATE_LIMITED,
          `[${provider}] All accounts rate limited`,
          credentials.retryAfter,
          credentials.retryAfterHuman
        )
      );
    }
    if ("allExpired" in credentials && credentials.allExpired) {
      return rejectBeforeDispatch(
        errorResponse(
          HTTP_STATUS.UNAUTHORIZED,
          `[${provider}] All ${credentials.expiredCount || 1} connection(s) authentication expired — please reconnect in the dashboard`
        )
      );
    }

    providerConfig = buildSyncedEndpointProviderConfig(
      provider,
      credentials as Record<string, unknown>,
      providerConfig
    );
    if (!providerConfig) {
      return rejectBeforeDispatch(
        errorResponse(
          HTTP_STATUS.BAD_REQUEST,
          `No base URL configured for embedding provider: ${provider}`
        )
      );
    }
  }

  const matchingNode = providerConfig
    ? null
    : (ownerNode ?? embeddingNodes.validProviderNodes.find((n) => n.prefix === provider));
  if (matchingNode) {
    const baseUrl = String(matchingNode.baseUrl).replace(/\/+$/, "");
    // #6925: a private/LAN node reaching this fallback (e.g. a matching
    // prefix that skipped the dynamicProviders pass above) must never be
    // forced through bearer-auth — only a non-private host falls back to
    // apikey/bearer credential resolution.
    let nodeHostname = "";
    try {
      nodeHostname = new URL(matchingNode.baseUrl).hostname;
    } catch {
      nodeHostname = "";
    }
    const isNoAuthLocal = nodeHostname !== "" && isNoAuthLocalEmbeddingHost(nodeHostname);
    providerConfig = {
      id: matchingNode.prefix,
      baseUrl: `${baseUrl}/embeddings`,
      authType: isNoAuthLocal ? "none" : "apikey",
      authHeader: isNoAuthLocal ? "none" : "bearer",
      models: [],
    };
    credentialsProviderId = matchingNode.id || provider;
    isLocalProviderNode = isNoAuthLocal;
    log.info(
      "EMBED",
      `Resolved custom embedding provider: ${provider} -> ${providerConfig.baseUrl}`
    );
  }

  if (!providerConfig) {
    return rejectBeforeDispatch(
      errorResponse(
        HTTP_STATUS.BAD_REQUEST,
        formatUnknownEmbeddingProviderError(provider, resolvedModel)
      )
    );
  }

  // Restricted when the API key carries an allowlist or a connection is pinned.
  const isRestricted = allowedConnections !== null || Boolean(routeScope.connectionId);
  const canRotateGemini =
    !routeScope.connectionId && !syncedEndpointRoute && providerConfig.authType !== "none";
  const excludedGeminiConnectionIds = new Set<string>();
  type LastGeminiFailure = {
    result: Awaited<ReturnType<typeof handleEmbedding>>;
    effectiveModel: string | null;
    selectedConnectionId: string | null;
    responseHeaders: Headers;
    isLocalPreDispatch: boolean;
  };
  let lastGeminiFailure: LastGeminiFailure | null = null;

  const finalizeGeminiFailure = (failure: LastGeminiFailure): Response => {
    const failureResp = embeddingFailureResponse(
      failure.result,
      {
        provider,
        model: failure.effectiveModel,
        startTime,
        connectionId: failure.selectedConnectionId,
        comboStrategy: options.isCombo ? (options.comboStrategy ?? null) : null,
      },
      ctx,
      options,
      failure.responseHeaders
    );
    if (failure.isLocalPreDispatch) {
      const failureMeta = failure.result as {
        errorCode?: GeminiPreDispatchErrorCode;
        exhaustedBucket?: GeminiQuotaBucket;
        retryAfterMs?: number;
      };
      if (failureMeta.errorCode && failureMeta.exhaustedBucket) {
        markTrustedGeminiPreDispatchResponse(failureResp, {
          code: failureMeta.errorCode,
          bucket: failureMeta.exhaustedBucket,
          retryAfterMs: failureMeta.retryAfterMs,
        });
      }
    }
    return failureResp;
  };

  const MAX_GEMINI_ROTATIONS = 32;
  for (let attempt = 0; attempt < MAX_GEMINI_ROTATIONS; attempt++) {
    const attemptSelectionOptions =
      excludedGeminiConnectionIds.size > 0
        ? {
            ...credentialSelectionOptions,
            excludeConnectionIds: Array.from(excludedGeminiConnectionIds),
          }
        : credentialSelectionOptions;

    if (!credentials && providerConfig.authType !== "none") {
      credentials = await getProviderCredentials(
        credentialsProviderId,
        null,
        allowedConnections,
        resolvedModel || null,
        attemptSelectionOptions
      );
      if (
        excludedGeminiConnectionIds.size > 0 &&
        (!credentials ||
          ("allRateLimited" in credentials && credentials.allRateLimited) ||
          ("allExpired" in credentials && credentials.allExpired))
      ) {
        if (lastGeminiFailure) {
          return finalizeGeminiFailure(lastGeminiFailure);
        }
      }
      if (!credentials) {
        return rejectBeforeDispatch(
          errorResponse(HTTP_STATUS.BAD_REQUEST, formatMissingEmbeddingCredentialsError(provider))
        );
      }
      if ("allRateLimited" in credentials && credentials.allRateLimited) {
        return rejectBeforeDispatch(
          unavailableResponse(
            HTTP_STATUS.RATE_LIMITED,
            `[${provider}] All accounts rate limited`,
            credentials.retryAfter,
            credentials.retryAfterHuman
          )
        );
      }
      if ("allExpired" in credentials && credentials.allExpired) {
        return rejectBeforeDispatch(
          errorResponse(
            HTTP_STATUS.UNAUTHORIZED,
            `[${provider}] All ${credentials.expiredCount || 1} connection(s) authentication expired — please reconnect in the dashboard`
          )
        );
      }
    } else if (
      !credentials &&
      (isRestricted ||
        isLocalProviderNode ||
        provider === "ollama-local" ||
        provider === "lmstudio")
    ) {
      // No-auth providers (Ollama, LM Studio, private/LAN provider nodes) need no
      // credentials, but a configured connection can still provide a custom local
      // host, a pinned proxy, and quota-share scope. getProviderCredentials
      // ("lmstudio") resolves the dashboard's hyphenated "lm-studio" connection
      // via the provider search pool/alias (#11233). Only an unconfigured provider
      // (no connection rows at all) proceeds without credentials against the
      // static/node default. When the API key restricts connections, a connection
      // is pinned (dashboard test / combo target), or connections are configured
      // (all disabled, expired, cooling or not advertising the model), fail closed
      // instead: an anonymous localhost dispatch would bypass that configuration.
      const localCredentials = await getProviderCredentials(
        credentialsProviderId,
        null,
        allowedConnections,
        resolvedModel || null,
        attemptSelectionOptions
      );
      if (localCredentials && "allExpired" in localCredentials && localCredentials.allExpired) {
        return rejectBeforeDispatch(
          errorResponse(
            HTTP_STATUS.UNAUTHORIZED,
            `[${provider}] All ${localCredentials.expiredCount || 1} connection(s) authentication expired — please reconnect in the dashboard`
          )
        );
      }
      const failClosed =
        isRestricted || (await hasConfiguredLocalProviderConnections(credentialsProviderId));
      if (failClosed) {
        if (!localCredentials) {
          return rejectBeforeDispatch(
            errorResponse(
              HTTP_STATUS.BAD_REQUEST,
              `No matching connection for embedding provider: ${provider}`
            )
          );
        }
        if ("allRateLimited" in localCredentials && localCredentials.allRateLimited) {
          return rejectBeforeDispatch(
            unavailableResponse(
              HTTP_STATUS.RATE_LIMITED,
              `[${provider}] All accounts rate limited`,
              localCredentials.retryAfter,
              localCredentials.retryAfterHuman
            )
          );
        }
      }
      if (
        localCredentials &&
        !("allRateLimited" in localCredentials) &&
        !("allExpired" in localCredentials)
      ) {
        credentials = localCredentials;
      }
    }

    // GitHub Copilot: renew or mint the exchanged copilotToken before dispatch.
    credentials = await ensureCopilotEmbeddingToken(providerConfig, provider, credentials);

    // #474: when the request used a bare model name (no "/" — e.g. an alias that
    // resolved to "auto") and the selected connection declares a defaultModel,
    // resolve the bare name to that real model ID before the upstream call so the
    // provider receives a concrete model. A "/"-qualified name is left untouched.
    // Only an unresolved placeholder qualifies: a model the registry (or synced
    // endpoint route) already recognized must never be swapped for the
    // connection's default — that is typically a chat model (e.g. gpt-4o).
    const isUnresolvedModel =
      !resolvedModel ||
      (resolvedModel === "auto" && !providerConfig.models.some((m) => m.id === resolvedModel));
    const connectionDefaultModel =
      isUnresolvedModel &&
      credentials &&
      typeof (credentials as { defaultModel?: unknown }).defaultModel === "string"
        ? ((credentials as { defaultModel?: string }).defaultModel as string)
        : null;
    const effectiveModel = resolveBareModelToConnectionDefault(
      modelStr,
      resolvedModel,
      connectionDefaultModel
    );

    // Resolve the connection-level proxy so the upstream embedding request honors
    // the same per-connection pinning as chat, image generation, and count_tokens
    // (#1904-style behavior). Without this, embeddings silently fall back to the
    // global/env proxy and ignore a connection's pinned proxy. Ported from
    // upstream decolua/9router#1701.
    let proxyInfo: Awaited<ReturnType<typeof resolveProxyForConnection>> | null = null;
    const connectionIdForProxy = (credentials as { connectionId?: string } | null)?.connectionId;
    if (connectionIdForProxy) {
      try {
        proxyInfo = await resolveProxyForConnection(connectionIdForProxy);
      } catch (err) {
        log.error(
          "EMBED",
          `Failed to resolve proxy for connection ${connectionIdForProxy}: ${err}`
        );
      }
    }

    // #10347 — the selected connection id lets handleEmbedding cool the account on a hard
    // upstream failure; X-OmniRoute-Selected-Connection-Id hands it to combo.ts attribution.
    const selectedConnectionId =
      (credentials as { connectionId?: string } | null)?.connectionId ||
      routeScope.connectionId ||
      connectionIdForProxy ||
      null;
    const comboStrategy = options.isCombo ? (options.comboStrategy ?? null) : null;
    // Lets targetTimeoutRunner attribute a synthetic 504 to the connection that stalled.
    recordComboTargetSelectedConnection(options.signal, selectedConnectionId);

    const runEmbedding = () =>
      handleEmbedding({
        body:
          effectiveModel !== resolvedModel
            ? { ...body, model: `${provider}/${effectiveModel}` }
            : body,
        // getProviderCredentials returns a richer connection object; handleEmbedding
        // reads auth plus the optional local baseUrl override. Bridge the wider
        // selection type to the handler's narrow credential shape.
        credentials: credentials as {
          apiKey?: string;
          accessToken?: string;
          copilotToken?: string | null;
          connectionId?: string | null;
          providerSpecificData?: Record<string, unknown> | null;
          rateLimitOverrides?: Record<string, number> | null;
          tier?: string | null;
        } | null,
        log,
        resolvedProvider: providerConfig,
        resolvedModel: effectiveModel,
        clientRawRequest: options.clientRawRequest || null,
        apiKeyId: options.apiKeyId || null,
        apiKeyName: options.apiKeyName || null,
        connectionId: selectedConnectionId,
        signal: options.signal ?? null,
        requestedModel: ctx.requestedModel,
        comboName: options.comboName ?? null,
        comboStepId: options.comboStepId ?? null,
        comboExecutionKey: options.comboExecutionKey ?? null,
        correlationId: ctx.correlationId,
        modelPinned: Boolean(options.modelPinned),
        sourceFormat: options.sourceFormat ?? "openai",
        isCombo: Boolean(options.isCombo),
      });

    const result = connectionIdForProxy
      ? await runWithProxyContext(proxyInfo?.proxy || null, runEmbedding)
      : await runEmbedding();

    const responseHeaders = new Headers(result.headers);
    if (selectedConnectionId) {
      responseHeaders.set("X-OmniRoute-Selected-Connection-Id", selectedConnectionId);
    }
    // A combo attempt leaves X-Correlation-Id to the outer combo response.
    if (!options.isCombo) responseHeaders.set("X-Correlation-Id", ctx.correlationId);

    if (result.success) {
      // A healthy response resets the stall strikes recorded via the selected connection.
      clearConnectionTimeoutStrikes(selectedConnectionId);
      if (credentials) await clearRecoveredProviderState(credentials as Record<string, unknown>);
      responseHeaders.set("Content-Type", "application/json");
      const usage = (result.data as { usage?: Record<string, number> })?.usage ?? null;
      const costUsd = usage ? await calculateCost(provider, effectiveModel ?? "", usage) : 0;
      attachOmniRouteMetaHeaders(responseHeaders, {
        provider,
        model: effectiveModel,
        usage,
        costUsd,
        latencyMs: Date.now() - startTime,
        requestId: ctx.correlationId,
        strategy: options.isCombo ? (comboStrategy ?? "priority") : "single",
      });
      recordEmbeddingUsage({
        provider,
        model: effectiveModel,
        usage,
        costUsd,
        startTime,
        connectionId: (credentials as { connectionId?: string } | null)?.connectionId || null,
        apiKeyId: options.apiKeyId || null,
        apiKeyName: options.apiKeyName || null,
        comboStrategy,
        endpoint: ctx.endpoint,
        requestUnits: (result as { requestUnits?: number }).requestUnits,
      });
      return new Response(JSON.stringify(result.data), {
        status: result.status,
        headers: responseHeaders,
      });
    }

    const resultMeta = result as {
      isLocalGeminiPreDispatch?: boolean;
      isUpstreamResponse?: boolean;
      errorCode?: GeminiPreDispatchErrorCode;
      exhaustedBucket?: GeminiQuotaBucket;
      retryAfterMs?: number;
    };
    const isLocalGeminiPreDispatch =
      result.status === 429 &&
      resultMeta.isLocalGeminiPreDispatch === true &&
      isGeminiPreDispatchRateLimitCode(resultMeta.errorCode);
    // Only a confirmed upstream 429 rotates; a local quota-share block also returns 429
    // but must not hop to a sibling that may sit outside the quota pool.
    const isUpstreamGemini429 =
      provider === "gemini" && result.status === 429 && resultMeta.isUpstreamResponse === true;

    // Unpinned Gemini 429 (local pre-dispatch exhaustion or upstream 429):
    // exclude this connection for the current request and rotate through remaining
    // active sibling keys before returning 429 / letting combo.ts fail over.
    // Local pre-dispatch 429s never mutate persistent cooldown state; upstream 429s
    // were already classified and locked inside handleEmbedding -> markAccountUnavailable.
    if (
      (isLocalGeminiPreDispatch || isUpstreamGemini429) &&
      canRotateGemini &&
      selectedConnectionId &&
      !excludedGeminiConnectionIds.has(selectedConnectionId)
    ) {
      lastGeminiFailure = {
        result,
        effectiveModel,
        selectedConnectionId,
        responseHeaders,
        isLocalPreDispatch: isLocalGeminiPreDispatch,
      };
      excludedGeminiConnectionIds.add(selectedConnectionId);
      credentials = null;
      continue;
    }

    // Do NOT mark the account here — see embeddingFailureResponse.
    const failureResp = embeddingFailureResponse(
      result,
      {
        provider,
        model: effectiveModel,
        startTime,
        connectionId: selectedConnectionId,
        comboStrategy,
      },
      ctx,
      options,
      responseHeaders
    );
    if (isLocalGeminiPreDispatch && resultMeta.errorCode && resultMeta.exhaustedBucket) {
      markTrustedGeminiPreDispatchResponse(failureResp, {
        code: resultMeta.errorCode,
        bucket: resultMeta.exhaustedBucket,
        retryAfterMs: resultMeta.retryAfterMs,
      });
    }
    return failureResp;
  }

  if (lastGeminiFailure) {
    return finalizeGeminiFailure(lastGeminiFailure);
  }

  return rejectBeforeDispatch(
    errorResponse(HTTP_STATUS.BAD_REQUEST, formatMissingEmbeddingCredentialsError(provider))
  );
}
