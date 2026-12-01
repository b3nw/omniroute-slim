/**
 * Request attribution for /v1/embeddings: the correlation header, failed-attempt usage
 * rows, and terminal rejected-request rows, so combo embeddings keep the client's
 * requested model, combo and correlation id in call_logs / usage_history.
 */
import * as log from "@/sse/utils/logger";
import { saveRequestUsage } from "@/lib/usage/usageHistory";

/** Request-level fields of EmbeddingHandlerOptions that a rejected-request row needs. */
type EmbeddingRejectionSource = {
  apiKeyId?: string | null;
  apiKeyName?: string | null;
  clientRawRequest?: { body: Record<string, unknown> } | null;
  sourceFormat?: string | null;
};

/**
 * Record a failed embedding attempt in usage_history (chat persistFailureUsage parity),
 * so a combo step that failed over still shows up with its combo strategy.
 */
export function recordEmbeddingFailureUsage(entry: {
  provider: string;
  model: string | null | undefined;
  status: number;
  startTime: number;
  connectionId: string | null;
  apiKeyId: string | null;
  apiKeyName: string | null;
  comboStrategy: string | null;
  endpoint: string;
}): void {
  const latencyMs = Date.now() - entry.startTime;
  const status = String(entry.status || 502);
  saveRequestUsage({
    provider: entry.provider || "unknown",
    model: entry.model || "unknown",
    tokens: { prompt_tokens: 0, total_tokens: 0 },
    status,
    success: false,
    latencyMs,
    timeToFirstTokenMs: latencyMs,
    errorCode: status,
    timestamp: new Date().toISOString(),
    connectionId: entry.connectionId || undefined,
    apiKeyId: entry.apiKeyId || undefined,
    apiKeyName: entry.apiKeyName || undefined,
    comboStrategy: entry.comboStrategy || undefined,
    endpoint: entry.endpoint,
  }).catch((err) => {
    log.warn("EMBED", `Failed to save embedding failure usage: ${(err as Error)?.message}`);
  });
}

/**
 * Record a successful embedding in usage_history (fire-and-forget). `requestUnits` is the
 * metered item count (Google meters batched embeddings per item, Issue #53); defaults to 1.
 */
export function recordEmbeddingSuccessUsage(entry: {
  provider: string;
  model: string | null | undefined;
  usage: Record<string, number> | null;
  startTime: number;
  connectionId: string | null;
  apiKeyId: string | null;
  apiKeyName: string | null;
  comboStrategy: string | null;
  endpoint: string;
  requestUnits?: number;
}): void {
  const latencyMs = Date.now() - entry.startTime;
  saveRequestUsage({
    provider: entry.provider || "unknown",
    model: entry.model || "unknown",
    tokens: entry.usage ?? { prompt_tokens: 0, total_tokens: 0 },
    status: "200",
    success: true,
    latencyMs,
    timeToFirstTokenMs: latencyMs,
    errorCode: null,
    timestamp: new Date().toISOString(),
    connectionId: entry.connectionId || undefined,
    apiKeyId: entry.apiKeyId || undefined,
    apiKeyName: entry.apiKeyName || undefined,
    comboStrategy: entry.comboStrategy || undefined,
    endpoint: entry.endpoint,
    requestUnits: entry.requestUnits,
  }).catch((err) => {
    log.warn("EMBED", `Failed to save embedding usage: ${(err as Error)?.message}`);
  });
}

/** Request identity resolved once per client request and threaded into every combo attempt. */
export interface EmbeddingRequestContext {
  requestedModel: string;
  correlationId: string;
  endpoint: string;
  startTime: number;
}

export type EmbeddingComboInfo = { name: string; strategy: string | null };

/** Stamp X-Correlation-Id, re-wrapping (body stream untouched) only when headers are immutable. */
export function withCorrelationIdHeader(response: Response, correlationId: string): Response {
  try {
    response.headers.set("X-Correlation-Id", correlationId);
    return response;
  } catch {
    const headers = new Headers(response.headers);
    headers.set("X-Correlation-Id", correlationId);
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }
}

/**
 * Log a rejection that never produced an upstream attempt row (combo exhausted, dimension
 * conflict, non-combo pre-dispatch rejection) to call_logs + usage_history, as chat does
 * for rejected combos, then return the response with X-Correlation-Id. Best-effort and
 * awaited, so no write outlives the request.
 */
export async function recordEmbeddingRejection(
  response: Response,
  options: EmbeddingRejectionSource,
  ctx: EmbeddingRequestContext,
  attribution: { combo?: EmbeddingComboInfo; provider?: string }
): Promise<Response> {
  const { combo } = attribution;
  try {
    const { recordRejectedRequestUsage, describeRejectedResponse, resolveRejectedComboProvider } =
      await import("@/sse/handlers/rejectedRequestUsage");
    await recordRejectedRequestUsage({
      status: response.status,
      model: ctx.requestedModel,
      requestedModel: ctx.requestedModel,
      provider: combo
        ? resolveRejectedComboProvider(ctx.requestedModel, combo.name)
        : attribution.provider || "-",
      endpoint: ctx.endpoint,
      requestType: "embeddings",
      error: await describeRejectedResponse(
        response,
        combo ? `Combo ${combo.name} failed` : "Embedding request rejected"
      ),
      comboName: combo?.name ?? null,
      comboStrategy: combo?.strategy ?? null,
      apiKeyId: options.apiKeyId ?? null,
      apiKeyName: options.apiKeyName ?? null,
      correlationId: ctx.correlationId,
      startTime: ctx.startTime,
      requestBody: options.clientRawRequest?.body ?? null,
      sourceFormat: options.sourceFormat ?? "openai",
    });
  } catch (err) {
    log.warn("EMBED", `Failed to record rejected embedding: ${(err as Error)?.message}`);
  }
  return withCorrelationIdHeader(response, ctx.correlationId);
}
