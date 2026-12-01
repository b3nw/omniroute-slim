/**
 * Decisions-only providers and models (#13987, #14498, #39).
 *
 * These providers hold a credential and a registry entry (models, pricing,
 * discovery) but have no chat shape: their only dispatch surface is
 * POST /v1/systemone. Chat routing, chat catalogs and combos must never select
 * them — without the guard, getExecutor() would hand the provider key to the
 * DefaultExecutor and post a chat body to the decisions endpoint.
 *
 * Gemini Decision 1 is the model-level equivalent on a chat provider: the
 * `gemini` credential serves chat, but `gemini-decision-1` is served only by
 * POST /v1/decisions (Google's native Decisions API).
 */
import { TYPESAFE_SYSTEMONE_PROVIDER_ID } from "./systemOneRegistry.ts";

export const DECISIONS_ONLY_PROVIDER_IDS: ReadonlySet<string> = new Set([
  TYPESAFE_SYSTEMONE_PROVIDER_ID,
]);

export const GEMINI_DECISION_MODEL_ID = "gemini-decision-1";
export const GEMINI_DECISION_QUALIFIED_MODEL_ID = "gemini/gemini-decision-1";

const GEMINI_DECISION_IDS: ReadonlySet<string> = new Set([
  GEMINI_DECISION_MODEL_ID,
  GEMINI_DECISION_QUALIFIED_MODEL_ID,
]);

export function isDecisionsOnlyProvider(provider: string | null | undefined): boolean {
  if (typeof provider !== "string") return false;
  return DECISIONS_ONLY_PROVIDER_IDS.has(provider.trim().toLowerCase());
}

/** `gemini-decision-1` or `gemini/gemini-decision-1`, in any casing. */
export function isGeminiDecisionModelId(modelId: string | null | undefined): boolean {
  if (typeof modelId !== "string") return false;
  return GEMINI_DECISION_IDS.has(modelId.trim().toLowerCase());
}

/** A provider/model pair that only the decisions endpoints can serve. */
export function isDecisionsOnlyModel(
  provider: string | null | undefined,
  modelId: string | null | undefined
): boolean {
  if (isDecisionsOnlyProvider(provider)) return true;
  return provider?.trim().toLowerCase() === "gemini" && isGeminiDecisionModelId(modelId);
}

/**
 * Chat-endpoint rejection message for a client model string (`provider/model`
 * or a bare id), or null when the model may be dispatched as chat.
 */
export function decisionsOnlyChatRejection(modelStr: string | null | undefined): string | null {
  if (typeof modelStr !== "string") return null;
  if (isGeminiDecisionModelId(modelStr)) {
    return "Gemini Decision 1 requires POST /v1/decisions";
  }
  const slash = modelStr.indexOf("/");
  const provider = slash > 0 ? modelStr.slice(0, slash) : "";
  if (!isDecisionsOnlyProvider(provider)) return null;
  return `Provider "${provider.trim().toLowerCase()}" is a System One decisions provider and does not support chat completions; use the /v1/systemone endpoint instead.`;
}
