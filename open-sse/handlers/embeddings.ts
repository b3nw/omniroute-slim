/**
 * Embedding Handler
 *
 * Handles POST /v1/embeddings requests.
 * Proxies to upstream embedding providers using OpenAI-compatible format.
 *
 * Request format (OpenAI-compatible):
 * {
 *   "model": "nebius/Qwen/Qwen3-Embedding-8B",
 *   "input": "text" | ["text1", "text2"],
 *   "dimensions": 4096,       // optional
 *   "encoding_format": "float" // optional
 * }
 */

import {
  getEmbeddingProvider,
  getEmbeddingModelDefaultParams,
  getEmbeddingModelModalities,
  parseEmbeddingModel,
  type EmbeddingModality,
  type EmbeddingProvider,
} from "../config/embeddingRegistry.ts";
import { saveCallLog } from "@/lib/usageDb";
import { createRequestLogger } from "../utils/requestLogger.ts";
import { isDetailedLoggingEnabled } from "@/lib/db/detailedLogs";
import { getCallLogPipelineCaptureStreamChunks } from "@/lib/logEnv";
import { toJsonErrorPayload } from "@/shared/utils/upstreamError";
import { stripStaleEncodingHeaders } from "../utils/upstreamResponseHeaders.ts";
import { sanitizeErrorMessage } from "../utils/error.ts";
import { resolveEmbeddingsUpstreamUrl } from "../utils/urlSanitize.ts";
import { fetchRemoteImage } from "@/shared/network/remoteImageFetch";
import {
  hasStructuredEmbeddingInput,
  prepareJinaMixedEmbeddingInput,
  prepareStructuredEmbeddingRequest,
} from "./embeddingStructuredInput.ts";
import { MAX_EMBEDDING_INLINE_ITEM_BYTES } from "@/shared/validation/schemas/apiV1";
import { markAccountUnavailable } from "../../src/sse/services/auth.ts";
import {
  collectJinaNativeModalities,
  isJinaNativeEmbeddingInput,
} from "@/shared/validation/jinaNativeEmbeddingInput";
import {
  collectGeminiNativeModalities,
  isGeminiEmbedding2Family,
  isGeminiNativeEmbeddingInput,
} from "@/shared/validation/geminiNativeEmbeddingInput";
import {
  classifyComboTimeoutAbort,
  disarmComboTargetTimeout,
} from "../services/combo/comboAbortReasons.ts";
import { isLocalStreamLifecycleError } from "@/shared/utils/circuitBreaker";
import { getGitHubCopilotChatHeaders } from "../config/providerHeaderProfiles.ts";
import {
  incrementTokenUsage,
  releaseGeminiQuotaReservation,
  reserveGeminiPreDispatchLimit,
  type GeminiKeyTierSource,
  type GeminiQuotaReservation,
  type GeminiRateLimitOverrides,
} from "../services/geminiRateLimitTracker.ts";
import { observeGemini429Response } from "../services/geminiQuotaSelfHeal.ts";

interface ClientRawRequest {
  endpoint: string;
  body: Record<string, unknown>;
  headers: Record<string, string>;
}

/**
 * Flatten a single embedding item's vector to the OpenAI-spec `number[]` shape.
 *
 * Some OpenAI-compatible embedding backends — notably a llama.cpp
 * `llama-server --embedding --pooling ...` instance — return each vector wrapped in one
 * extra array level: `[[...floats]]` instead of `[...floats]` for a single input. That
 * extra level is silently spec-breaking, since a standard OpenAI-SDK consumer reading
 * `response.data[i].embedding` gets a length-1 array holding the real vector instead of
 * the vector itself. Unwrap only that single redundant level; vectors that are already
 * flat (or genuinely multi-row) are left untouched. See issue #9089.
 */
function flattenSingleRowEmbedding(item: unknown): void {
  if (!item || typeof item !== "object" || !("embedding" in item)) return;
  const record = item as { embedding: unknown };
  const embedding = record.embedding;
  if (
    Array.isArray(embedding) &&
    embedding.length === 1 &&
    Array.isArray(embedding[0]) &&
    typeof embedding[0][0] === "number"
  ) {
    record.embedding = embedding[0];
  }
}

const EMBEDDING_LOG_STRING_MAX_CHARS = 128;

/** Count numbers in a (possibly nested) number array; returns null if non-numeric content. */
function countEmbeddingFloats(value: unknown[]): number | null {
  let count = 0;
  const stack: unknown[] = [value];
  while (stack.length > 0) {
    const current = stack.pop();
    if (typeof current === "number") {
      count++;
    } else if (Array.isArray(current)) {
      for (let i = 0; i < current.length; i++) stack.push(current[i]);
    } else {
      return null;
    }
  }
  return count;
}

function summarizeEmbeddingItemForLog(item: unknown): unknown {
  if (!item || typeof item !== "object" || Array.isArray(item)) return item;
  const clone: Record<string, unknown> = { ...(item as Record<string, unknown>) };
  const embedding = clone.embedding;
  if (Array.isArray(embedding)) {
    const floats = countEmbeddingFloats(embedding);
    if (floats !== null) clone.embedding = `[embedding: ${floats} floats]`;
  } else if (typeof embedding === "string" && embedding.length > EMBEDDING_LOG_STRING_MAX_CHARS) {
    clone.embedding = `[embedding_base64: ${embedding.length} chars]`;
  }
  return clone;
}

/**
 * Produce a log-safe copy of an embeddings payload: vectors are replaced by short
 * summaries so request logs / call-log artifacts don't retain multi-KB float arrays.
 * Never mutates the input; the client response must keep the full vectors.
 */
export function summarizeEmbeddingsPayloadForLog(payload: unknown): unknown {
  if (!payload || typeof payload !== "object") return payload;
  if (Array.isArray(payload)) return payload.map(summarizeEmbeddingItemForLog);
  const envelope: Record<string, unknown> = { ...(payload as Record<string, unknown>) };
  if (Array.isArray(envelope.data)) {
    envelope.data = envelope.data.map(summarizeEmbeddingItemForLog);
  }
  return envelope;
}

/** Request identity + attribution shared by every call-log row of one embedding attempt. */
interface EmbeddingCallLogContext {
  body: Record<string, unknown>;
  provider: string;
  model: string | null;
  clientRawRequest: ClientRawRequest | null;
  requestedModel: string | null;
  comboName: string | null;
  comboStepId: string | null;
  comboExecutionKey: string | null;
  correlationId: string | null;
  modelPinned: boolean;
  sourceFormat: string | null;
  logRequestBody: Record<string, unknown>;
  apiKeyId: string | null;
  apiKeyName: string | null;
  connectionId: string | null;
  startTime: number;
}

/**
 * Shared call-log fields for the upstream-error, success, and exception rows, so combo
 * attempts keep the client's requested model, combo step and correlation id in
 * /dashboard/logs (the routed target model alone lost the combo attribution).
 */
export function buildEmbeddingCallLogEntry(
  ctx: EmbeddingCallLogContext,
  pipelinePayloads: unknown
): Record<string, unknown> {
  const bodyModel = typeof ctx.body.model === "string" ? ctx.body.model : null;
  return {
    method: "POST",
    path: ctx.clientRawRequest?.endpoint || "/v1/embeddings",
    requestType: "embeddings",
    model: `${ctx.provider}/${ctx.model}`,
    requestedModel: ctx.requestedModel ?? bodyModel,
    provider: ctx.provider,
    comboName: ctx.comboName || null,
    comboStepId: ctx.comboStepId || null,
    comboExecutionKey: ctx.comboExecutionKey || ctx.comboStepId || null,
    correlationId: ctx.correlationId || null,
    modelPinned: Boolean(ctx.modelPinned),
    sourceFormat: ctx.sourceFormat || "openai",
    targetFormat: "openai",
    requestBody: ctx.logRequestBody,
    pipelinePayloads,
    apiKeyId: ctx.apiKeyId,
    apiKeyName: ctx.apiKeyName,
    connectionId: ctx.connectionId,
    duration: Date.now() - ctx.startTime,
  };
}

const UNKNOWN_ERROR = "Unknown error";

/** abort(reason) can reject with a raw string or a message-less value; never read err.message blindly. */
function safeErrorMessage(err: unknown): string {
  if (err instanceof Error) return err.message || err.name || UNKNOWN_ERROR;
  const message =
    typeof err === "string" ? err : (err as { message?: unknown } | null | undefined)?.message;
  if (typeof message === "string") return message || UNKNOWN_ERROR;
  return String(err ?? UNKNOWN_ERROR);
}

/**
 * Metered request units of one embedding call: the item count. Google meters
 * `:batchEmbedContents` per item for both RPM and RPD (Issue #53), so a batch of N
 * `requests` (or N OpenAI `input` items on the shim) consumes N units; otherwise 1.
 */
export function countEmbeddingRequestUnits(
  upstreamBody: Record<string, unknown>,
  input: unknown
): number {
  if (Array.isArray(upstreamBody.requests) && upstreamBody.requests.length > 0) {
    return upstreamBody.requests.length;
  }
  return Array.isArray(input) && input.length > 0 ? input.length : 1;
}

/** Skip quota enforcement and the upstream fetch once the request is already aborted. */
function throwIfAborted(signal: AbortSignal | null | undefined): void {
  if (signal?.aborted) throw signal.reason ?? new Error("Request aborted");
}

type EmbeddingCatchFailure = {
  isRequestAborted: boolean;
  logStatus: number;
  logError: string;
  returnStatus: number;
  returnError: string;
};

const REQUEST_ABORTED = "Request aborted";

/**
 * Classify a thrown fetch/body-read failure (chatCore parity). Client aborts, hedge
 * cancellations and non-Error abort reasons are 499; OmniRoute's own combo timeouts log
 * 504 but still return 499, because targetTimeoutRunner already answered with the typed
 * 504 and a 499 keeps combo.ts from striking a lockout/cooldown on a healthy target.
 */
function classifyEmbeddingCatchFailure(
  err: unknown,
  signal: AbortSignal | null | undefined
): EmbeddingCatchFailure {
  const comboTimeout = classifyComboTimeoutAbort(err, signal);
  if (comboTimeout) {
    return {
      isRequestAborted: true,
      logStatus: comboTimeout.status,
      logError: comboTimeout.message,
      returnStatus: 499,
      returnError: REQUEST_ABORTED,
    };
  }
  if (isLocalStreamLifecycleError(err) || Boolean(signal?.aborted)) {
    return {
      isRequestAborted: true,
      logStatus: 499,
      logError: REQUEST_ABORTED,
      returnStatus: 499,
      returnError: REQUEST_ABORTED,
    };
  }
  const errorMessage = safeErrorMessage(err);
  return {
    isRequestAborted: false,
    logStatus: 502,
    logError: errorMessage,
    returnStatus: 502,
    returnError: `Embedding provider error: ${sanitizeErrorMessage(errorMessage)}`,
  };
}

/** Log and persist a thrown embedding attempt, returning the handler's failure result. */
function recordEmbeddingCatchFailure(params: {
  err: unknown;
  signal: AbortSignal | null | undefined;
  provider: string;
  log?: { info: (...args: unknown[]) => void; error: (...args: unknown[]) => void };
  reqLogger: Awaited<ReturnType<typeof createRequestLogger>>;
  upstreamBody: Record<string, unknown>;
  detailedLoggingEnabled: boolean;
  callLogContext: EmbeddingCallLogContext;
}) {
  const { err, provider, log, reqLogger } = params;
  const failure = classifyEmbeddingCatchFailure(err, params.signal);
  if (failure.isRequestAborted) {
    log?.info("EMBED", `${provider} request aborted (${failure.logStatus}): ${failure.logError}`);
  } else {
    log?.error("EMBED", `${provider} fetch error: ${failure.logError}`);
  }
  reqLogger.logError(err, params.upstreamBody);
  const pipelinePayloads = params.detailedLoggingEnabled ? reqLogger.getPipelinePayloads() : null;
  saveCallLog({
    ...buildEmbeddingCallLogEntry(params.callLogContext, pipelinePayloads),
    status: failure.logStatus,
    error: failure.logError,
  }).catch(() => {});
  return { success: false, status: failure.returnStatus, error: failure.returnError };
}

type EmbeddingCredentials = {
  apiKey?: string | null;
  accessToken?: string | null;
  copilotToken?: string | null;
  connectionId?: string | null;
  providerSpecificData?: Record<string, unknown> | null;
  rateLimitOverrides?: GeminiRateLimitOverrides | null;
  tier?: string | null;
  billingTier?: string | null;
  billingMode?: string | null;
  freeTier?: boolean | null;
  rateLimitOptOut?: boolean | null;
  enforceRateLimits?: boolean | null;
} | null;

/** Token stored under the provider's `tokenField` (top level first, then providerSpecificData). */
function providerFieldToken(
  providerConfig: EmbeddingProvider,
  credentials: EmbeddingCredentials
): string | null {
  const field = providerConfig.tokenField;
  if (!field || !credentials) return null;
  const top = credentials[field];
  if (typeof top === "string" && top.trim()) return top.trim();
  const nested = credentials.providerSpecificData?.[field];
  return typeof nested === "string" && nested.trim() ? nested.trim() : null;
}

/**
 * Bearer/API token for the upstream call. A provider with a `tokenField`
 * (Copilot's exchanged copilotToken) authenticates with that field only: a
 * missing token fails with 401 instead of leaking the raw OAuth accessToken.
 */
function resolveEmbeddingToken(
  providerConfig: EmbeddingProvider,
  credentials: EmbeddingCredentials
): string | null {
  if (providerConfig.tokenField) return providerFieldToken(providerConfig, credentials);
  return credentials?.apiKey || credentials?.accessToken || null;
}

/** Base request headers; GitHub Copilot also needs the chat executor's identity headers. */
function buildEmbeddingBaseHeaders(providerConfig: EmbeddingProvider): Record<string, string> {
  return providerConfig.identityHeaders === "github-copilot"
    ? getGitHubCopilotChatHeaders("application/json")
    : { "Content-Type": "application/json" };
}

/** Copilot answers 400 on a bare string `input`, so wrap it when the provider requires arrays. */
function normalizeEmbeddingInput(providerConfig: EmbeddingProvider, input: unknown): unknown {
  return providerConfig.requiresArrayInput && typeof input === "string" ? [input] : input;
}

/**
 * Handle embedding request.
 * Supports both hardcoded cloud providers and dynamic local provider_nodes.
 * When resolvedProvider is passed, uses it directly (injection pattern from route handler).
 * Falls back to hardcoded registry lookup for backward compatibility.
 */
export async function handleEmbedding({
  body,
  credentials,
  log,
  resolvedProvider = null,
  resolvedModel = null,
  clientRawRequest = null,
  apiKeyId = null,
  apiKeyName = null,
  connectionId = null,
  signal = null,
  requestedModel = null,
  comboName = null,
  comboStepId = null,
  comboExecutionKey = null,
  correlationId = null,
  modelPinned = false,
  sourceFormat = null,
  isCombo = false,
}: {
  body: Record<string, unknown>;
  credentials: EmbeddingCredentials;
  log?: { info: (...args: unknown[]) => void; error: (...args: unknown[]) => void };
  resolvedProvider?: EmbeddingProvider | null;
  resolvedModel?: string | null;
  clientRawRequest?: ClientRawRequest | null;
  apiKeyId?: string | null;
  apiKeyName?: string | null;
  connectionId?: string | null;
  signal?: AbortSignal | null;
  /** Model the client asked for (combo name / bare alias) before routing rewrote body.model. */
  requestedModel?: string | null;
  comboName?: string | null;
  comboStepId?: string | null;
  comboExecutionKey?: string | null;
  correlationId?: string | null;
  modelPinned?: boolean;
  sourceFormat?: string | null;
  isCombo?: boolean;
}) {
  // Use pre-resolved provider/model from route handler if available (supports dynamic provider_nodes).
  let provider: string | null;
  let model: string | null;
  let providerConfig: EmbeddingProvider | null;

  if (resolvedProvider) {
    provider = resolvedProvider.id;
    model = resolvedModel;
    providerConfig = resolvedProvider;
  } else {
    const parsed = parseEmbeddingModel(body.model as string);
    provider = parsed.provider;
    model = parsed.model;
    providerConfig = provider ? getEmbeddingProvider(provider) : null;
  }

  const startTime = Date.now();

  // Set up request logger for pipeline artifact capture
  const detailedLoggingEnabled = await isDetailedLoggingEnabled();
  const captureStreamChunks = getCallLogPipelineCaptureStreamChunks();
  const reqLogger = await createRequestLogger(
    provider || "openai",
    "openai",
    body.model as string,
    {
      enabled: detailedLoggingEnabled,
      captureStreamChunks,
      connectionId: connectionId || undefined,
      model: model || (body.model as string),
      provider: provider || undefined,
    }
  );

  // Log client raw request
  if (clientRawRequest) {
    reqLogger.logClientRawRequest(
      clientRawRequest.endpoint,
      clientRawRequest.body,
      clientRawRequest.headers
    );
  }

  // Summarized request body for call log (avoid storing large embedding input arrays)
  const logRequestBody = {
    model: body.model,
    input_count: Array.isArray(body.input) ? body.input.length : 1,
    dimensions: body.dimensions || undefined,
  };

  if (!provider) {
    return {
      success: false,
      status: 400,
      error: `Invalid embedding model: ${body.model}. Use format: provider/model`,
    };
  }

  if (!providerConfig) {
    return {
      success: false,
      status: 400,
      error: `Unknown embedding provider: ${provider}`,
    };
  }

  const callLogContext: EmbeddingCallLogContext = {
    body,
    provider,
    model,
    clientRawRequest,
    requestedModel,
    comboName,
    comboStepId,
    comboExecutionKey,
    correlationId,
    modelPinned,
    sourceFormat,
    logRequestBody,
    apiKeyId,
    apiKeyName,
    connectionId,
    startTime,
  };

  const structuredItems = Array.isArray(body.input)
    ? body.input.filter(
        (item): item is { type: EmbeddingModality } =>
          typeof item === "object" && item !== null && "type" in item
      )
    : [];
  const nativeModalities = [
    ...(isJinaNativeEmbeddingInput(body.input) ? collectJinaNativeModalities(body.input) : []),
    ...(isGeminiNativeEmbeddingInput(body.input) ? collectGeminiNativeModalities(body.input) : []),
  ].filter((modality) => modality !== "text");
  if (structuredItems.length > 0 || nativeModalities.length > 0) {
    const supportedModalities = getEmbeddingModelModalities(providerConfig, model);
    if (!supportedModalities) {
      return {
        success: false,
        status: 400,
        error: `Embedding model ${body.model} does not advertise structured embedding input support`,
      };
    }
    const unsupportedCanonical = structuredItems.find(
      (item) => !supportedModalities.includes(item.type)
    );
    if (unsupportedCanonical) {
      return {
        success: false,
        status: 400,
        error: `Embedding model ${body.model} does not support ${unsupportedCanonical.type} input`,
      };
    }
    const unsupportedNative = nativeModalities.find(
      (modality) => !supportedModalities.includes(modality)
    );
    if (unsupportedNative) {
      return {
        success: false,
        status: 400,
        error: `Embedding model ${body.model} does not support ${unsupportedNative} input`,
      };
    }
  }

  // Build upstream request — start with standard fields, then forward extra fields
  // the client sent (e.g. input_type, user, truncate for NVIDIA NIM asymmetric models).
  const KNOWN_FIELDS = new Set(["model", "input", "dimensions", "encoding_format"]);

  let upstreamBody: Record<string, unknown> = {
    model: model,
    input: normalizeEmbeddingInput(providerConfig, body.input),
  };

  if (body.dimensions !== undefined) upstreamBody.dimensions = body.dimensions;
  if (body.encoding_format !== undefined) upstreamBody.encoding_format = body.encoding_format;

  for (const [key, value] of Object.entries(body)) {
    if (!KNOWN_FIELDS.has(key) && value !== undefined) {
      upstreamBody[key] = value;
    }
  }

  // Gemini embedding models (gemini-embedding-001 / -2-preview / text-embedding-004)
  // default to 3072-dim vectors. Clients targeting pgvector-style schemas typically
  // request a smaller size (e.g. 1536) via OpenAI's `dimensions` field, but Google's
  // OpenAI-compatibility shim at /v1beta/openai/embeddings does not document the
  // `dimensions` → `outputDimensionality` translation. Mirror the request value into
  // the Gemini-native `outputDimensionality` field so the upstream actually returns
  // the requested vector size. Ported from upstream decolua/9router#1366.
  if (provider === "gemini" && upstreamBody.outputDimensionality === undefined) {
    const outputDimensionality = Number(body.dimensions);
    if (Number.isFinite(outputDimensionality) && outputDimensionality > 0) {
      upstreamBody.outputDimensionality = outputDimensionality;
    }
  }

  // Inject model-level default params (e.g. NVIDIA NIM asymmetric models require
  // `input_type`) only for keys the client did not already supply, so a
  // client-sent value is never overwritten. Symmetric models carry no defaults
  // and are unaffected. See issue #1378.
  const defaultParams = getEmbeddingModelDefaultParams(providerConfig, model);
  if (defaultParams) {
    for (const [key, value] of Object.entries(defaultParams)) {
      if (upstreamBody[key] === undefined) {
        upstreamBody[key] = value;
      }
    }
  }

  let upstreamUrl = providerConfig.baseUrl;
  if (provider === "ollama-local" || provider === "lmstudio") {
    // Keyless local servers (#2824 ollama-local, #11233 lmstudio): honor the
    // configured connection's baseUrl when one was hydrated, and fall back to
    // the static localhost registry default otherwise.
    const configuredBaseUrl = credentials?.providerSpecificData?.baseUrl;
    const rawBaseUrl =
      typeof configuredBaseUrl === "string" && configuredBaseUrl.trim().length > 0
        ? configuredBaseUrl
        : providerConfig.baseUrl;
    // Shared O(n) helper: preserves custom proxy prefixes (e.g. /openai -> /openai/embeddings)
    // while normalizing bare origins and /v1 or /api/chat suffixes to /v1/embeddings.
    upstreamUrl = resolveEmbeddingsUpstreamUrl(rawBaseUrl);
  }
  let normalizeProviderResponse:
    ((data: Record<string, unknown>) => Record<string, unknown>) | null = null;

  // Build headers
  const headers = buildEmbeddingBaseHeaders(providerConfig);

  // Local providers with authType "none" accept keyless connections while still
  // forwarding configured credentials when authHeader is "bearer" / "x-api-key"
  // (e.g. Docker Model Runner optional API keys); providers with authHeader "none"
  // never emit an auth header.
  const token = resolveEmbeddingToken(providerConfig, credentials);
  if (token) {
    if (providerConfig.authHeader === "bearer") {
      headers["Authorization"] = `Bearer ${token}`;
    } else if (providerConfig.authHeader === "x-api-key") {
      headers["x-api-key"] = token;
    }
  } else if (providerConfig.authType !== "none") {
    return {
      success: false,
      status: 401,
      error: `No valid authentication token for provider ${provider}. Check provider credentials.`,
    };
  }

  // Jina v5 Omni native docs ({ text }, { image: url|base64 }, { content: [...] })
  // must reach api.jina.ai unchanged. Do not fetch those image URLs or collapse
  // to string[]. Canonical { type, source } items still go through the translator.
  const jinaNative = isJinaNativeEmbeddingInput(body.input);
  const geminiNative = isGeminiNativeEmbeddingInput(body.input);
  const canonicalStructured = hasStructuredEmbeddingInput(body.input);
  const passThroughJinaNative =
    providerConfig.structuredInputProtocol === "jina-v1" && jinaNative && !canonicalStructured;
  // gemini-embedding-2 aggregates a string[] on Google's OpenAI shim into one
  // vector. Always use embedContent / batchEmbedContents so N input items
  // become N embeddings. Native multimodal parts take the same path.
  const useGeminiNativeTransport =
    providerConfig.structuredInputProtocol === "gemini-embed-content" &&
    (isGeminiEmbedding2Family(model) || canonicalStructured || geminiNative || jinaNative);

  if (providerConfig.structuredInputProtocol === "jina-v1" && jinaNative && canonicalStructured) {
    try {
      const mixed = Array.isArray(body.input) ? body.input : [body.input];
      upstreamBody.input = await prepareJinaMixedEmbeddingInput(mixed, async (url) => {
        const result = await fetchRemoteImage(url, {
          guard: "public-only",
          maxBytes: MAX_EMBEDDING_INLINE_ITEM_BYTES,
          pinDns: true,
        });
        return { buffer: result.buffer, contentType: result.contentType || null };
      });
    } catch (error) {
      return { success: false, status: 400, error: sanitizeErrorMessage(error) };
    }
  } else if (useGeminiNativeTransport || (!passThroughJinaNative && canonicalStructured)) {
    if (!model) {
      return {
        success: false,
        status: 400,
        error: `Invalid embedding model: ${body.model}. Use format: provider/model`,
      };
    }
    try {
      const prepared = await prepareStructuredEmbeddingRequest(
        providerConfig,
        model,
        body,
        token ?? "",
        {
          fetchMedia: async (url) => {
            const result = await fetchRemoteImage(url, {
              guard: "public-only",
              maxBytes: MAX_EMBEDDING_INLINE_ITEM_BYTES,
              pinDns: true,
            });
            return { buffer: result.buffer, contentType: result.contentType || null };
          },
        }
      );
      upstreamBody = prepared.body;
      upstreamUrl = prepared.url;
      normalizeProviderResponse = prepared.normalizeResponse ?? null;
      if (prepared.authHeader) {
        delete headers.Authorization;
        delete headers["x-api-key"];
        headers[prepared.authHeader.name] = prepared.authHeader.value;
      }
    } catch (error) {
      return { success: false, status: 400, error: sanitizeErrorMessage(error) };
    }
  }

  if (log) {
    log.info(
      "EMBED",
      `${provider}/${model} | input: ${Array.isArray(body.input) ? body.input.length + " items" : "1 item"}`
    );
  }

  try {
    throwIfAborted(signal);
    // Quota share enforcement (fail-open: errors allow the request through)
    if (apiKeyId && connectionId && provider) {
      try {
        const { enforceQuotaShare } = await import("@/lib/quota/enforce");
        const quotaDecision = await enforceQuotaShare({
          apiKeyId,
          connectionId,
          provider,
          // Per-(key,model) cap — resolved embedding model id (same scope used in logs/routing).
          model: model || undefined,
        });
        if (quotaDecision.kind === "block") {
          return {
            success: false,
            status: quotaDecision.httpStatus ?? 429,
            error: quotaDecision.reason || "Quota share limit reached",
          };
        }
      } catch {
        // fail-open per B16
      }
    }

    // Log provider request and prepare serialized payload BEFORE reserving quota
    // so pre-send aborts or serialization failures never leak an RPM/RPD slot.
    reqLogger.logTargetRequest(upstreamUrl, headers, upstreamBody);
    const serializedUpstreamBody = JSON.stringify(upstreamBody);
    throwIfAborted(signal);

    // Atomic Gemini pre-dispatch RPM / TPM / RPD / TPD check + reservation (fail-open).
    // A batch of N items reserves N RPM/RPD units, matching Google's per-item metering.
    const effectiveGeminiConnectionId = connectionId || credentials?.connectionId || null;
    const requestUnits = countEmbeddingRequestUnits(upstreamBody, body.input);
    let geminiReservation: GeminiQuotaReservation | null = null;
    if (provider === "gemini" && model) {
      try {
        const limitCheck = reserveGeminiPreDispatchLimit(
          model,
          {
            connectionId: effectiveGeminiConnectionId,
            rateLimitOverrides: credentials?.rateLimitOverrides ?? null,
            credentials: credentials as GeminiKeyTierSource | null,
          },
          requestUnits
        );
        if (!limitCheck.allowed) {
          const retryHeaders = new Headers();
          if (limitCheck.retryAfterSeconds) {
            retryHeaders.set("Retry-After", String(limitCheck.retryAfterSeconds));
          }
          return {
            success: false,
            status: 429,
            error: limitCheck.message || `Gemini embedding rate limit reached for ${model}`,
            headers: retryHeaders,
            errorCode: limitCheck.errorCode,
            exhaustedBucket: limitCheck.exhaustedBucket,
            retryAfterMs: limitCheck.retryAfterMs,
            isLocalGeminiPreDispatch: true,
          };
        }
        geminiReservation = limitCheck.reservation ?? null;
      } catch {
        // fail-open
      }
    }

    let response: Response;
    let fetchStarted = false;
    try {
      throwIfAborted(signal);
      fetchStarted = true;
      response = await fetch(upstreamUrl, {
        method: "POST",
        headers,
        body: serializedUpstreamBody,
        signal: signal ?? undefined,
      });
    } catch (err) {
      if (!fetchStarted && geminiReservation) {
        releaseGeminiQuotaReservation(geminiReservation);
      }
      throw err;
    }
    // 2xx headers arrived: stop the combo startup timer so a slow body read is not cut off.
    // Non-2xx (e.g. an upstream 429) must keep it armed: the service layer may rotate to a
    // sibling key on the same signal, and that attempt still needs the startup deadline.
    if (response.ok) disarmComboTargetTimeout(signal);

    if (!response.ok) {
      const errorText = await response.text();
      let upstreamDetails: unknown;
      if (errorText) {
        try {
          upstreamDetails = JSON.parse(errorText);
        } catch {
          // non-JSON upstream error body
        }
      }
      if (provider === "gemini" && response.status === 429 && model) {
        observeGemini429Response(
          model,
          upstreamDetails !== undefined ? upstreamDetails : errorText,
          effectiveGeminiConnectionId
        );
      }
      if (log) {
        log.error("EMBED", `${provider} error ${response.status}: ${errorText.slice(0, 200)}`);
      }

      // Log provider response
      reqLogger.logProviderResponse(response.status, "", response.headers, errorText.slice(0, 500));

      // Build client error response
      const clientErrorBody = toJsonErrorPayload(
        errorText.slice(0, 500),
        "Embedding provider error"
      );
      reqLogger.logConvertedResponse(clientErrorBody);

      const pipelinePayloads = detailedLoggingEnabled ? reqLogger.getPipelinePayloads() : null;

      // Save error call log for Logger panel
      saveCallLog({
        ...buildEmbeddingCallLogEntry(callLogContext, pipelinePayloads),
        status: response.status,
        error: errorText.slice(0, 500),
      }).catch(() => {});

      // #10347 — persist a connection-level failure marker on a hard upstream failure so
      // the dead account is not re-selected and re-hit on the next embed request (chat
      // parity). markAccountUnavailable classifies the status via checkFallbackError: a
      // payment-required 402 becomes the TERMINAL state credits_exhausted (the terminal
      // marker excludes the account from selection until an operator resets it), benign
      // 4xx are a no-op, and terminal statuses are never overwritten. honors per-connection
      // disableCooling. The write must never break the error response path, so it is
      // best-effort.
      if (connectionId) {
        try {
          await markAccountUnavailable(
            connectionId,
            response.status,
            errorText,
            provider,
            model,
            null,
            {
              headers: response.headers,
              isCombo: Boolean(isCombo),
              upstreamDetails,
            }
          );
        } catch {
          // swallow — the upstream error response takes priority
        }
      }

      return {
        success: false,
        status: response.status,
        error: errorText,
        headers: stripStaleEncodingHeaders(response.headers),
        // Marks a genuine upstream error response (vs. a local quota-share / pre-dispatch
        // block) so the service layer only rotates sibling keys on real upstream 429s.
        isUpstreamResponse: true,
      };
    }

    const rawData = (await response.json()) as Record<string, unknown>;
    const data = (normalizeProviderResponse ? normalizeProviderResponse(rawData) : rawData) as {
      data?: unknown[] | unknown;
      usage?: { prompt_tokens?: number; total_tokens?: number };
    };

    // Log provider response
    reqLogger.logProviderResponse(
      response.status,
      "",
      response.headers,
      summarizeEmbeddingsPayloadForLog(data)
    );

    if (provider === "gemini" && model) {
      const promptTokens = data.usage?.prompt_tokens || data.usage?.total_tokens || 0;
      if (promptTokens > 0) {
        incrementTokenUsage(model, promptTokens, effectiveGeminiConnectionId, Date.now(), {
          rateLimitOverrides: credentials?.rateLimitOverrides ?? null,
          credentials: credentials as GeminiKeyTierSource | null,
        });
      }
    }

    // OpenAI-spec compliance (#9089): each item's `embedding` must be a flat number[].
    // Some OpenAI-compatible backends (e.g. a llama.cpp `llama-server --embedding`
    // instance) return the vector wrapped in one extra array level — `[[...floats]]`
    // instead of `[...floats]` — for a single input, which silently breaks any standard
    // OpenAI-SDK consumer doing `response.data[i].embedding`. Flatten that one redundant
    // level without touching providers that already return flat vectors.
    const responseItems = data.data || data;
    if (Array.isArray(responseItems)) {
      for (const item of responseItems) {
        flattenSingleRowEmbedding(item);
      }
    }

    // Normalize response to OpenAI format
    const normalizedResponse = {
      object: "list",
      data: data.data || data,
      model: `${provider}/${model}`,
      usage: data.usage || { prompt_tokens: 0, total_tokens: 0 },
    };

    // Log client response
    reqLogger.logConvertedResponse(summarizeEmbeddingsPayloadForLog(normalizedResponse));

    const pipelinePayloads = detailedLoggingEnabled ? reqLogger.getPipelinePayloads() : null;

    // Save success call log for Logger panel
    // Embeddings only have input tokens (prompt_tokens + total_tokens), no output/completion tokens
    saveCallLog({
      ...buildEmbeddingCallLogEntry(callLogContext, pipelinePayloads),
      status: 200,
      tokens: {
        prompt_tokens: data.usage?.prompt_tokens || data.usage?.total_tokens || 0,
        completion_tokens: 0,
      },
      responseBody: {
        usage: data.usage || null,
        object: "list",
        data_count: Array.isArray(data.data) ? data.data.length : 0,
      },
    }).catch(() => {});

    // Record quota consumption (fire-and-forget, never blocks)
    if (apiKeyId && connectionId && provider) {
      try {
        const { scheduleRecordConsumption } = await import("@/lib/quota/spendRecorder");
        scheduleRecordConsumption({
          apiKeyId,
          connectionId,
          provider,
          // Per-(key,model) cap accounting — same resolved model id used at enforce time.
          model: model || undefined,
          cost: {
            tokens: data.usage?.prompt_tokens || data.usage?.total_tokens || 0,
            requests: 1,
          },
        });
      } catch {
        // fail-open per B29
      }
    }

    return {
      success: true,
      data: normalizedResponse,
      headers: stripStaleEncodingHeaders(response.headers),
      requestUnits,
    };
  } catch (err) {
    return recordEmbeddingCatchFailure({
      err,
      signal,
      provider,
      log,
      reqLogger,
      upstreamBody,
      detailedLoggingEnabled,
      callLogContext,
    });
  }
}
