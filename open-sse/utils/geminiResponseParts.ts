// Shared helpers for the Gemini/Antigravity SSE → chat.completion collectors
// (executors/antigravity/sseCollect.ts and handlers/sseParser/geminiResponse.ts):
// thought-signature propagation and usageMetadata mapping.
import {
  buildGeminiThoughtSignatureKey,
  storeGeminiThoughtSignature,
} from "../services/geminiThoughtSignatureStore.ts";

/** Gemini usageMetadata → OpenAI usage (thought tokens are part of completion_tokens). */
export function geminiUsageMetadataToOpenAIUsage(
  um: Record<string, unknown>
): Record<string, unknown> {
  const num = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : 0);
  const thoughts = num(um.thoughtsTokenCount);
  const cached = num(um.cachedContentTokenCount);
  return {
    prompt_tokens: num(um.promptTokenCount),
    completion_tokens: num(um.candidatesTokenCount) + thoughts,
    total_tokens: num(um.totalTokenCount),
    ...(thoughts > 0 ? { completion_tokens_details: { reasoning_tokens: thoughts } } : {}),
    ...(cached > 0 ? { prompt_tokens_details: { cached_tokens: cached } } : {}),
  };
}

export function readPartThoughtSignature(part: Record<string, unknown>): string | undefined {
  const signature = part.thoughtSignature ?? part.thought_signature;
  return typeof signature === "string" && signature ? signature : undefined;
}

/**
 * Attach the pending thought signature to a collected tool call (so the client can
 * send it back) and cache it under the same key the request translator resolves.
 */
export function attachPendingThoughtSignature(
  state: { pendingThoughtSignature?: string | null; signatureNamespace?: string | null },
  toolCall: { id: string; thought_signature?: string }
): void {
  const signature = state.pendingThoughtSignature;
  if (!signature) return;
  toolCall.thought_signature = signature;
  storeGeminiThoughtSignature(
    buildGeminiThoughtSignatureKey(state.signatureNamespace ?? null, toolCall.id),
    signature
  );
  state.pendingThoughtSignature = null;
}
