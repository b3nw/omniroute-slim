// /v1beta (agy / @google/genai) parity helpers for openai-to-gemini.ts. Honors the
// exact native Gemini fields the /v1beta ingress records in `_omniroute*` hints
// (see ../../helpers/geminiV1betaHints.ts) and keeps assistant media parts. Kept
// out of the host file, which sits at the file-size cap.

import { convertOpenAIContentToParts } from "../../helpers/geminiHelper.ts";
import { adaptGeminiThinkingHint } from "../../helpers/geminiThinkingAdaptation.ts";
import {
  buildGeminiResponseFormatFromHint,
  buildGeminiSamplingConfig,
  readGeminiThinkingHint,
  readGeminiTopKHint,
} from "../../helpers/geminiV1betaHints.ts";
import type { GeminiContent, GeminiGenerationConfig, GeminiPart } from "./helpers.ts";

export { isNonThinkingGeminiModel } from "../../helpers/geminiThinkingAdaptation.ts";
export {
  hasGeminiV1betaToolsHint,
  readGeminiToolConfigHint,
  stripAntigravityClaudeUnsupportedSampling,
} from "../../helpers/geminiV1betaHints.ts";

type ThinkingConfig = NonNullable<GeminiGenerationConfig["thinkingConfig"]>;

/**
 * Resolve generationConfig.thinkingConfig from the exact client thinkingConfig, adapted
 * to the target model by the shared adaptGeminiThinkingHint (same as gemini-cli):
 * Gemini 3+ keeps thinkingLevel, budget-only models get a capped thinkingBudget, and
 * an includeThoughts-only hint stays as-is. Returns null when there is no hint (or
 * nothing applicable), so the caller keeps the reasoning_effort / thinking /
 * default-injection paths — non-thinking models are guarded by the caller.
 */
export function resolveV1betaThinkingConfig(
  model: string,
  body: Record<string, unknown>
): ThinkingConfig | null {
  const hint = readGeminiThinkingHint(body);
  return hint ? adaptGeminiThinkingHint(model, hint) : null;
}

/**
 * The thought part's own signature (the /v1beta ingress keeps it as
 * reasoning_signature). Gemini-only: Claude via Antigravity never gets a Gemini one.
 */
export function reasoningSignatureField(
  model: string,
  msg: Record<string, unknown>
): { thoughtSignature?: string } {
  const signature = msg.reasoning_signature;
  return typeof signature === "string" && signature && !model.toLowerCase().includes("claude")
    ? { thoughtSignature: signature }
    : {};
}

/**
 * Claude via Antigravity: drop Gemini per-part signatures from media parts (they are
 * Gemini replay metadata, meaningless to Claude). Mutates the translator's own parts.
 */
export function stripMediaThoughtSignatures(contents: GeminiContent[] | undefined): void {
  for (const content of contents ?? []) {
    for (const part of content.parts ?? []) {
      if ((part.inlineData || part.fileData) && "thoughtSignature" in part) {
        delete part.thoughtSignature;
      }
    }
  }
}

/**
 * Apply topK, candidateCount/seed/penalties and the exact response format onto
 * the Gemini generationConfig. The topK hint wins over a bare body.top_k.
 * candidateCount is only ever 1 (the Gemini response decoders are single-candidate).
 */
export function applyV1betaGenerationConfig(
  generationConfig: GeminiGenerationConfig,
  body: Record<string, unknown>
): void {
  const topK = readGeminiTopKHint(body);
  if (topK !== undefined) generationConfig.topK = topK;
  Object.assign(generationConfig, buildGeminiSamplingConfig(body));
}

/** Exact responseMimeType/responseSchema/responseJsonSchema from the hint, if any. */
export function applyV1betaResponseFormat(
  generationConfig: GeminiGenerationConfig,
  body: Record<string, unknown>
): boolean {
  const format = buildGeminiResponseFormatFromHint(body);
  if (!format) return false;
  Object.assign(generationConfig, format);
  return true;
}

/**
 * Visible assistant content parts. Text-only content keeps the historical single
 * text part; array content with images/files keeps those as inlineData/fileData
 * parts instead of dropping them.
 */
export function buildAssistantContentParts(content: unknown): GeminiPart[] {
  if (!content) return [];
  if (typeof content === "string") return [{ text: content }];
  const parts = convertOpenAIContentToParts(content).filter(
    (part) => !("text" in part) || (typeof part.text === "string" && part.text !== "")
  );
  if (parts.every((part) => typeof part.text === "string")) {
    const text = parts.map((part) => part.text as string).join("");
    return text ? [{ text }] : [];
  }
  return parts;
}
