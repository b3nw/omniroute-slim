// Cloud Code request shaping for the Antigravity executor: toolConfig resolution,
// safety-settings filtering and the internal-marker strip on the envelope.
// Extracted from antigravity.ts (file-size cap).
import { normalizeGeminiToolConfig } from "../../translator/helpers/geminiV1betaHints.ts";
import { sanitizeGeminiToolName } from "../../translator/helpers/geminiToolsSanitizer.ts";

// #5003: Antigravity rejects this category with a hard 400.
const ANTIGRAVITY_UNSUPPORTED_SAFETY_CATEGORIES = new Set<string>([
  "HARM_CATEGORY_CIVIC_INTEGRITY",
]);

export function getAntigravitySafetySettings(safetySettings: unknown): unknown[] | undefined {
  if (!Array.isArray(safetySettings)) return undefined;

  return safetySettings.filter((setting) => {
    const category =
      setting && typeof setting === "object" ? (setting as { category?: unknown }).category : null;
    return typeof category !== "string" || !ANTIGRAVITY_UNSUPPORTED_SAFETY_CATEGORIES.has(category);
  });
}

/**
 * toolConfig for a Cloud Code request. With tools present, the caller's own
 * functionCallingConfig (ANY / NONE / AUTO / VALIDATED and allowedFunctionNames —
 * set by the translator from tool_choice or a native client's toolConfig) is kept,
 * and VALIDATED is only the default when none was supplied. Without tools the
 * existing toolConfig passes through untouched (normally absent).
 *
 * `sanitizeNames` re-sanitizes allowedFunctionNames when the declarations
 * themselves were re-sanitized (the Claude whitelist path rebuilds them).
 */
export function resolveAntigravityToolConfig(
  toolConfig: unknown,
  hasTools: boolean,
  sanitizeNames = false
): unknown {
  if (!hasTools) return toolConfig;
  return (
    normalizeGeminiToolConfig(
      toolConfig,
      sanitizeNames ? (name) => sanitizeGeminiToolName(name) : undefined
    ) ?? { functionCallingConfig: { mode: "VALIDATED" } }
  );
}

/** Drop OmniRoute-internal `_omniroute*` markers from the envelope's passthrough fields. */
export function stripInternalEnvelopeFields(fields: Record<string, unknown>): void {
  for (const key of Object.keys(fields)) {
    if (key.startsWith("_omniroute")) delete fields[key];
  }
}
