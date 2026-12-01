/**
 * Dashboard model-test probe for Gemini Decision 1 (#20648, adapted to POST /v1/decisions).
 *
 * `gemini-decision-1` is not a chat model: a chat-completion test would fail and could
 * auto-hide it. The probe asks one `noul` question through the native Decisions route and
 * reads the typed answer back.
 */
import { isGeminiDecisionModelId } from "@omniroute/open-sse/config/decisionsProviders";

export function isGeminiDecisionProbe(providerId: string, model: string): boolean {
  return providerId === "gemini" && isGeminiDecisionModelId(model);
}

export function decisionProbeBody() {
  return {
    model: "gemini/gemini-decision-1",
    input: "The parcel is damaged.",
    questions: { damaged: { type: "noul", instructions: "Does the text report damage?" } },
  };
}

/** The probe answer as text (a zero probability is a valid answer), or "" when absent. */
export function decisionProbeText(payload: unknown): string {
  const answer = (payload as { answers?: { damaged?: { type?: string; noul?: number } } })?.answers
    ?.damaged;
  return answer?.type === "noul" && Number.isFinite(answer.noul) ? String(answer.noul) : "";
}
