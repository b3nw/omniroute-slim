/**
 * Map native Gemini `generationConfig` / `toolConfig` onto the internal OpenAI
 * chat body (dual channel, see open-sse/translator/helpers/geminiV1betaHints.ts):
 *
 *   - a portable OpenAI field every target understands (reasoning_effort, stop,
 *     n, seed, penalties, response_format, tool_choice), and
 *   - the exact Gemini value in an `_omnirouteGemini*` hint for Gemini egress.
 *
 * Bare `top_k` and `body.reasoning` are never emitted: OpenAI-compatible
 * upstreams reject or misread them. topK only travels in the hint.
 */

import {
  GEMINI_GENERATION_HINT,
  GEMINI_RESPONSE_FORMAT_HINT,
  GEMINI_THINKING_HINT,
  GEMINI_TOOL_CONFIG_HINT,
  convertGeminiSchemaToJsonSchema,
  isOpenAIObjectRootJsonSchema,
  normalizeBaseMimeType,
  type GeminiResponseFormatHint,
  type GeminiThinkingHint,
} from "@omniroute/open-sse/translator/helpers/geminiV1betaHints.ts";

type JsonRecord = Record<string, unknown>;

function asRecord(value: unknown): JsonRecord | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonRecord) : null;
}

function pick(record: JsonRecord, camel: string, snake: string): unknown {
  return record[camel] !== undefined && record[camel] !== null ? record[camel] : record[snake];
}

function finiteNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

const LEVEL_TO_EFFORT: Record<string, string> = {
  NONE: "none",
  MINIMAL: "minimal",
  LOW: "low",
  MEDIUM: "medium",
  HIGH: "high",
};

function effortFromBudget(budget: number): string | undefined {
  if (budget === 0) return "none";
  if (budget < 0) return undefined; // -1 = dynamic thinking: leave the target default
  if (budget <= 2048) return "low";
  if (budget <= 16384) return "medium";
  return "high";
}

/** The `includeThoughts` the client asked for, if any (threaded into the response). */
export function readRequestedIncludeThoughts(generationConfig: unknown): boolean | undefined {
  const gc = asRecord(generationConfig);
  const tc = asRecord(gc && pick(gc, "thinkingConfig", "thinking_config"));
  const value = tc ? pick(tc, "includeThoughts", "include_thoughts") : undefined;
  return typeof value === "boolean" ? value : undefined;
}

function applyThinkingConfig(out: JsonRecord, gc: JsonRecord): void {
  const tc = asRecord(pick(gc, "thinkingConfig", "thinking_config"));
  if (!tc) return;
  const hint: GeminiThinkingHint = {};
  const level = pick(tc, "thinkingLevel", "thinking_level");
  if (typeof level === "string" && level.trim()) hint.thinkingLevel = level.trim();
  const budget = finiteNumber(pick(tc, "thinkingBudget", "thinking_budget"));
  if (budget !== undefined) hint.thinkingBudget = Math.trunc(budget);
  const includeThoughts = pick(tc, "includeThoughts", "include_thoughts");
  if (typeof includeThoughts === "boolean") hint.includeThoughts = includeThoughts;
  if (Object.keys(hint).length === 0) return;

  const effort = hint.thinkingLevel
    ? LEVEL_TO_EFFORT[hint.thinkingLevel.toUpperCase()]
    : hint.thinkingBudget !== undefined
      ? effortFromBudget(hint.thinkingBudget)
      : undefined;
  if (effort) out.reasoning_effort = effort;
  out[GEMINI_THINKING_HINT] = hint;
}

/**
 * The exact Gemini format always travels in the hint. The portable `response_format`
 * is only emitted when OpenAI can enforce it: `json_schema` needs an object root and a
 * JSON (or omitted) MIME type, and a schema never degrades to `json_object`. Every
 * other format reaches non-Gemini targets as system guidance (see
 * applyGeminiResponseFormatFallbackForNonGemini); messages are never touched here.
 *
 * The hint keeps the caller's schema verbatim for Gemini-family egress; only the
 * portable copy is converted to JSON Schema. A `nullable: true` root becomes
 * `type: ["object", "null"]`, which is not an OpenAI object root, so it falls back to
 * guidance instead of a json_schema OpenAI would reject.
 */
function applyResponseFormat(out: JsonRecord, gc: JsonRecord): void {
  const hint: GeminiResponseFormatHint = {};
  const mime = pick(gc, "responseMimeType", "response_mime_type");
  if (typeof mime === "string" && mime) hint.responseMimeType = mime;
  const schema = pick(gc, "responseSchema", "response_schema");
  if (schema !== undefined && schema !== null) hint.responseSchema = schema;
  const jsonSchema = pick(gc, "responseJsonSchema", "response_json_schema");
  if (jsonSchema !== undefined && jsonSchema !== null) hint.responseJsonSchema = jsonSchema;
  if (Object.keys(hint).length === 0) return;

  out[GEMINI_RESPONSE_FORMAT_HINT] = hint;
  const baseMime = normalizeBaseMimeType(hint.responseMimeType);
  const hasSchema = hint.responseSchema !== undefined || hint.responseJsonSchema !== undefined;
  const portableSchema =
    asRecord(convertGeminiSchemaToJsonSchema(hint.responseJsonSchema)) ??
    asRecord(convertGeminiSchemaToJsonSchema(hint.responseSchema));
  if (
    portableSchema &&
    isOpenAIObjectRootJsonSchema(portableSchema) &&
    (!baseMime || baseMime === "application/json")
  ) {
    out.response_format = {
      type: "json_schema",
      json_schema: { name: "response", schema: portableSchema },
    };
  } else if (!hasSchema && baseMime === "application/json") {
    out.response_format = { type: "json_object" };
  } else if (!hasSchema && baseMime === "text/plain") {
    out.response_format = { type: "text" };
  }
}

/** Map generationConfig onto the internal body (mutates `out`). */
export function applyGeminiGenerationConfig(out: JsonRecord, generationConfig: unknown): void {
  const gc = asRecord(generationConfig);
  if (!gc) return;

  const maxTokens = finiteNumber(pick(gc, "maxOutputTokens", "max_output_tokens"));
  if (maxTokens !== undefined) out.max_tokens = maxTokens;
  const temperature = finiteNumber(gc.temperature);
  if (temperature !== undefined) out.temperature = temperature;
  const topP = finiteNumber(pick(gc, "topP", "top_p"));
  if (topP !== undefined) out.top_p = topP;

  const stop = pick(gc, "stopSequences", "stop_sequences");
  if (Array.isArray(stop)) {
    const sequences = stop.filter((value): value is string => typeof value === "string" && !!value);
    if (sequences.length > 0) out.stop = sequences;
  }

  const topK = finiteNumber(pick(gc, "topK", "top_k"));
  if (topK !== undefined) out[GEMINI_GENERATION_HINT] = { topK };

  const candidateCount = finiteNumber(pick(gc, "candidateCount", "candidate_count"));
  if (candidateCount !== undefined && Number.isInteger(candidateCount) && candidateCount >= 1) {
    out.n = candidateCount;
  }
  const seed = finiteNumber(gc.seed);
  if (seed !== undefined && Number.isInteger(seed)) out.seed = seed;
  const presence = finiteNumber(pick(gc, "presencePenalty", "presence_penalty"));
  if (presence !== undefined) out.presence_penalty = presence;
  const frequency = finiteNumber(pick(gc, "frequencyPenalty", "frequency_penalty"));
  if (frequency !== undefined) out.frequency_penalty = frequency;

  applyResponseFormat(out, gc);
  applyThinkingConfig(out, gc);
}

/** Map toolConfig.functionCallingConfig → tool_choice + exact hint (mutates `out`). */
export function applyGeminiToolConfig(out: JsonRecord, toolConfig: unknown): void {
  const record = asRecord(toolConfig);
  const fcc = asRecord(record && pick(record, "functionCallingConfig", "function_calling_config"));
  const mode = typeof fcc?.mode === "string" ? fcc.mode.trim().toUpperCase() : "";
  if (!record || !fcc || !mode) return;
  const rawNames = pick(fcc, "allowedFunctionNames", "allowed_function_names");
  const names = Array.isArray(rawNames)
    ? rawNames.filter((name): name is string => typeof name === "string" && !!name)
    : [];

  if (mode === "AUTO" || mode === "VALIDATED") out.tool_choice = "auto";
  else if (mode === "NONE") out.tool_choice = "none";
  else if (mode === "ANY") {
    out.tool_choice =
      names.length === 1 ? { type: "function", function: { name: names[0] } } : "required";
  }

  out[GEMINI_TOOL_CONFIG_HINT] = {
    functionCallingConfig: { mode, ...(names.length > 0 ? { allowedFunctionNames: names } : {}) },
  };
}
