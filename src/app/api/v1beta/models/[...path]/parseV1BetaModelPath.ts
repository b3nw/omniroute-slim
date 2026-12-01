/**
 * Parse the catch-all `[...path]` segments of `/v1beta/models/{model}:{action}`.
 *
 * Pure and dependency-light so it can be unit-tested without the chat-handler
 * graph (same reason `convertGeminiToInternal` lives beside the route).
 *
 * The @google/genai SDK addresses a model as `models/{name}:{action}`. Clients
 * that already carry a `models/` prefix in the name (agy, model lists returned by
 * GET /v1beta/models) produce `/v1beta/models/models/{name}`, and OmniRoute model
 * ids can span several segments (`openrouter/google/gemini-2.5-pro:free`,
 * `fireworks/accounts/fireworks/models/llama-v3p1-70b-instruct`). So:
 *   - the action is split from the LAST segment only, on its LAST colon, which
 *     keeps colons that belong to the model id (`:free`, `llama3:8b`);
 *   - only LEADING `models` segments are stripped; non-leading ones are part of
 *     the model id;
 *   - every raw segment is checked with `hasUnsafeModelIdSyntax` BEFORE it is
 *     decoded, so an encoded dot/slash/backslash/`#`/`?`/NUL can never turn into a
 *     path-changing character after decoding.
 */

import { hasUnsafeModelIdSyntax } from "@omniroute/open-sse/utils/modelIdSafety.ts";

export type V1BetaModelAction = "generateContent" | "streamGenerateContent";

export type V1BetaModelPathResult =
  | { ok: true; model: string; action: V1BetaModelAction; stream: boolean }
  | { ok: false; status: 400 | 501; message: string };

/** Gemini RPCs that exist upstream but are not implemented by this route. */
const UNIMPLEMENTED_GEMINI_ACTIONS = new Set([
  "countTokens",
  "embedContent",
  "batchEmbedContents",
  "predict",
  "predictLongRunning",
]);

const CONTROL_CHARS = /[\x00-\x1f]/;

function invalid(message: string): V1BetaModelPathResult {
  return { ok: false, status: 400, message };
}

function decodeSegment(raw: unknown): string | V1BetaModelPathResult {
  if (typeof raw !== "string" || raw.trim() === "") return invalid("Empty model path segment");
  if (hasUnsafeModelIdSyntax(raw)) return invalid("Invalid model path");
  if (CONTROL_CHARS.test(raw)) return invalid("Invalid model path");
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return invalid("Malformed percent-encoding in model path");
  }
  if (
    decoded.trim() === "" ||
    decoded === "." ||
    decoded === ".." ||
    decoded.includes("/") ||
    decoded.includes("\\") ||
    CONTROL_CHARS.test(decoded)
  ) {
    return invalid("Invalid model path");
  }
  return decoded;
}

export function parseV1BetaModelPath(segments: unknown): V1BetaModelPathResult {
  if (!Array.isArray(segments) || segments.length === 0) {
    return invalid("Missing model in request path");
  }

  const modelSegments: string[] = [];
  for (const raw of segments) {
    const decoded = decodeSegment(raw);
    if (typeof decoded !== "string") return decoded;
    modelSegments.push(decoded);
  }

  const last = modelSegments[modelSegments.length - 1];
  const colonIndex = last.lastIndexOf(":");
  const action = colonIndex === -1 ? "" : last.slice(colonIndex + 1);
  if (!action) return invalid("Missing :generateContent or :streamGenerateContent action");
  if (UNIMPLEMENTED_GEMINI_ACTIONS.has(action)) {
    return { ok: false, status: 501, message: `Gemini action "${action}" is not implemented` };
  }
  if (action !== "generateContent" && action !== "streamGenerateContent") {
    return invalid(`Unsupported Gemini action "${action}"`);
  }

  const lastModelSegment = last.slice(0, colonIndex);
  if (!lastModelSegment) return invalid("Missing model in request path");
  modelSegments[modelSegments.length - 1] = lastModelSegment;

  while (modelSegments.length > 0 && modelSegments[0] === "models") modelSegments.shift();

  if (modelSegments.length === 0 || modelSegments.some((segment) => segment === "")) {
    return invalid("Missing model in request path");
  }
  const model = modelSegments.join("/");
  if (hasUnsafeModelIdSyntax(model)) return invalid("Invalid model path");

  return { ok: true, model, action, stream: action === "streamGenerateContent" };
}
