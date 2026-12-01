/**
 * Internal side channels that carry native Gemini v1beta request fields across the
 * OpenAI-shaped pipeline without loss.
 *
 * The /v1beta ingress (`convertGeminiToInternal`) maps every Gemini field to its
 * portable OpenAI equivalent (reasoning_effort, response_format, tool_choice, stop,
 * n, seed, penalties) so non-Gemini targets keep working, and ALSO records the exact
 * Gemini values in these `_omniroute*` fields. Gemini egress (openai-to-gemini,
 * geminiCli) prefers the exact values; every other egress drops them, because
 * `stripInternalBodyFields` removes any `_omniroute*` key before dispatch. The
 * gemini-cli target translates inside its executor, so `prepareUpstreamBody` keeps
 * only these keys for it and the executor's wire finalizer strips them.
 */

import { FORMATS } from "../formats.ts";
import { normalizeBaseMimeType } from "./dataUri.ts";
import { convertGeminiSchemaToJsonSchema } from "./geminiSchemaToJsonSchema.ts";

export { normalizeBaseMimeType, convertGeminiSchemaToJsonSchema };

export const GEMINI_THINKING_HINT = "_omnirouteGeminiThinkingConfig";
export const GEMINI_GENERATION_HINT = "_omnirouteGeminiGenerationConfig";
export const GEMINI_RESPONSE_FORMAT_HINT = "_omnirouteGeminiResponseFormat";
export const GEMINI_TOOL_CONFIG_HINT = "_omnirouteGeminiToolConfig";
/**
 * Set (non-Gemini egress only) when the allowlist leaves no callable declaration, so
 * translators that cannot carry tool history without tools (Kiro, Claude) flatten it.
 * The `_omnirouteGemini` prefix guarantees deleteGeminiV1betaHints() strips it.
 */
export const GEMINI_TOOLS_DISABLED_HINT = "_omnirouteGeminiToolsDisabledByAllowlist";
/**
 * Set by the /v1beta ingress when the request declares native functionDeclarations.
 * Their `nullable: true` reaches the OpenAI shape as a JSON Schema null union, so
 * Gemini-family egress must turn it back into `nullable: true` instead of flattening it.
 */
export const GEMINI_V1BETA_TOOLS_HINT = "_omnirouteGeminiV1betaTools";
export const GEMINI_V1BETA_HINT_KEYS = [
  GEMINI_THINKING_HINT,
  GEMINI_GENERATION_HINT,
  GEMINI_RESPONSE_FORMAT_HINT,
  GEMINI_TOOL_CONFIG_HINT,
  GEMINI_V1BETA_TOOLS_HINT,
] as const;
const GEMINI_V1BETA_HINT_PREFIX = "_omnirouteGemini";

/**
 * Drop every `_omnirouteGemini*` hint from a non-Gemini egress body (mutates).
 * Matching by prefix keeps hints added later from leaking either.
 */
export function deleteGeminiV1betaHints(body: unknown): void {
  const record = asRecord(body);
  if (!record) return;
  for (const key of Object.keys(record)) {
    if (key.startsWith(GEMINI_V1BETA_HINT_PREFIX)) delete record[key];
  }
}

export type GeminiThinkingHint = {
  thinkingLevel?: string;
  thinkingBudget?: number;
  includeThoughts?: boolean;
};

export type GeminiResponseFormatHint = {
  responseMimeType?: string;
  responseSchema?: unknown;
  responseJsonSchema?: unknown;
};

type JsonRecord = Record<string, unknown>;

function asRecord(value: unknown): JsonRecord | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonRecord) : null;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function readGeminiThinkingHint(body: unknown): GeminiThinkingHint | null {
  const raw = asRecord(asRecord(body)?.[GEMINI_THINKING_HINT]);
  if (!raw) return null;
  const hint: GeminiThinkingHint = {};
  if (typeof raw.thinkingLevel === "string" && raw.thinkingLevel.trim()) {
    hint.thinkingLevel = raw.thinkingLevel.trim();
  }
  const budget = finiteNumber(raw.thinkingBudget);
  if (budget !== undefined) hint.thinkingBudget = Math.trunc(budget);
  if (typeof raw.includeThoughts === "boolean") hint.includeThoughts = raw.includeThoughts;
  return Object.keys(hint).length > 0 ? hint : null;
}

export function readGeminiTopKHint(body: unknown): number | undefined {
  return finiteNumber(asRecord(asRecord(body)?.[GEMINI_GENERATION_HINT])?.topK);
}

export function readGeminiResponseFormatHint(body: unknown): GeminiResponseFormatHint | null {
  const raw = asRecord(asRecord(body)?.[GEMINI_RESPONSE_FORMAT_HINT]);
  if (!raw) return null;
  const hint: GeminiResponseFormatHint = {};
  if (typeof raw.responseMimeType === "string" && raw.responseMimeType) {
    hint.responseMimeType = raw.responseMimeType;
  }
  if (raw.responseSchema !== undefined && raw.responseSchema !== null) {
    hint.responseSchema = raw.responseSchema;
  }
  if (raw.responseJsonSchema !== undefined && raw.responseJsonSchema !== null) {
    hint.responseJsonSchema = raw.responseJsonSchema;
  }
  return Object.keys(hint).length > 0 ? hint : null;
}

/**
 * Normalize a Gemini `toolConfig` (from the hint or a native request): keep the
 * caller's `functionCallingConfig` (mode, allowedFunctionNames, ...) and map each
 * allowed name through `sanitizeName` so it matches the sanitized declarations.
 * Returns null when there is no usable functionCallingConfig mode.
 */
export function normalizeGeminiToolConfig(
  toolConfig: unknown,
  sanitizeName?: (name: string) => string
): JsonRecord | null {
  const record = asRecord(toolConfig);
  const fcc = asRecord(record?.functionCallingConfig);
  if (!record || !fcc || typeof fcc.mode !== "string" || !fcc.mode.trim()) return null;
  const names = Array.isArray(fcc.allowedFunctionNames)
    ? fcc.allowedFunctionNames.filter((name): name is string => typeof name === "string" && !!name)
    : null;
  const functionCallingConfig: JsonRecord = { ...fcc, mode: fcc.mode.trim().toUpperCase() };
  if (names) {
    functionCallingConfig.allowedFunctionNames = sanitizeName ? names.map(sanitizeName) : names;
  }
  return { ...record, functionCallingConfig };
}

export function readGeminiToolConfigHint(
  body: unknown,
  sanitizeName?: (name: string) => string
): JsonRecord | null {
  return normalizeGeminiToolConfig(asRecord(body)?.[GEMINI_TOOL_CONFIG_HINT], sanitizeName);
}

/** A declaration's function name: OpenAI `{ function: { name } }` or flat `{ name }`. */
function declaredToolName(tool: unknown): string {
  const record = asRecord(tool);
  const name = asRecord(record?.function)?.name ?? record?.name;
  return typeof name === "string" ? name : "";
}

/**
 * Non-Gemini targets have no native `allowedFunctionNames`, so the portable
 * `tool_choice` alone would still let the model call an excluded declaration.
 * Expose only the allowed declarations instead (Gemini-family egress keeps every
 * declaration plus the native toolConfig). When none of the declarations is
 * allowed, drop `tools` AND `tool_choice`: nothing stays callable and no strict
 * upstream sees a forced choice (or any choice) without tools. GEMINI_TOOLS_DISABLED_HINT
 * then tells the translator its tool history must not stay structured either.
 *
 * Non-mutating: returns `body` itself when there is nothing to restrict (mode NONE,
 * no allowlist, no tools array), otherwise a shallow copy.
 */
export function applyGeminiToolAllowlistForNonGemini<T>(body: T): T {
  const record = asRecord(body);
  const fcc = asRecord(readGeminiToolConfigHint(body)?.functionCallingConfig);
  const names = fcc?.allowedFunctionNames;
  if (!record || !fcc || fcc.mode === "NONE" || !Array.isArray(record.tools)) return body;
  if (!Array.isArray(names) || names.length === 0) return body;
  const allowed = new Set(names);
  const out: JsonRecord = {
    ...record,
    tools: record.tools.filter((tool) => allowed.has(declaredToolName(tool))),
  };
  if ((out.tools as unknown[]).length === 0) {
    delete out.tools;
    delete out.tool_choice;
    out[GEMINI_TOOLS_DISABLED_HINT] = true;
  }
  return out as T;
}

/** Whether the /v1beta allowlist removed every tool (see applyGeminiToolAllowlistForNonGemini). */
export function isToolsDisabledByGeminiPolicy(body: unknown): boolean {
  return asRecord(body)?.[GEMINI_TOOLS_DISABLED_HINT] === true;
}

/** Whether the tools came from native /v1beta functionDeclarations (see GEMINI_V1BETA_TOOLS_HINT). */
export function hasGeminiV1betaToolsHint(body: unknown): boolean {
  return asRecord(body)?.[GEMINI_V1BETA_TOOLS_HINT] === true;
}

/** Whether the request forbids tool calls (OpenAI `tool_choice` none or Gemini mode NONE). */
export function isToolChoiceNone(body: unknown): boolean {
  const record = asRecord(body);
  if (!record) return false;
  return (
    record.tool_choice === "none" ||
    asRecord(record.tool_choice)?.type === "none" ||
    asRecord(readGeminiToolConfigHint(body)?.functionCallingConfig)?.mode === "NONE"
  );
}

/** The active Gemini allowlist (mode not NONE, at least one name), or null. */
export function getGeminiAllowedToolNames(body: unknown): Set<string> | null {
  const fcc = asRecord(readGeminiToolConfigHint(body)?.functionCallingConfig);
  const names = fcc?.allowedFunctionNames;
  if (!fcc || fcc.mode === "NONE" || !Array.isArray(names) || names.length === 0) return null;
  return new Set(names as string[]);
}

/** Legacy name kept for existing importers; the full converter is a superset. */
export const lowercaseGeminiSchemaTypes = convertGeminiSchemaToJsonSchema;

/**
 * OpenAI Chat `response_format.json_schema` and Responses `text.format` reject any
 * root that is not a plain object schema (arrays, scalars, nullable unions, root
 * combinators or `$ref`) with HTTP 400. An unconverted OpenAPI `nullable: true` root
 * counts as a nullable union too.
 */
export function isOpenAIObjectRootJsonSchema(schema: unknown): boolean {
  const rec = asRecord(schema);
  return (
    !!rec &&
    rec.type === "object" &&
    rec.nullable !== true &&
    rec.anyOf === undefined &&
    rec.oneOf === undefined &&
    rec.allOf === undefined &&
    rec.$ref === undefined
  );
}

function stringifySchema(schema: JsonRecord): string | null {
  try {
    return JSON.stringify(schema, null, 2) ?? null;
  } catch {
    return null;
  }
}

/** JSON-schema guidance shared by the /v1beta fallback and the inlined portable format. */
function formatJsonSchemaGuidance(schema: JsonRecord): string | null {
  const schemaJson = stringifySchema(schema);
  return schemaJson
    ? `You must respond ONLY with valid JSON that conforms to this JSON schema (no markdown fences, no commentary):\n${schemaJson}`
    : null;
}

/** Prompt guidance for a response format the portable `response_format` cannot express. */
function buildResponseFormatGuidance(hint: GeminiResponseFormatHint): string | null {
  const baseMime = normalizeBaseMimeType(hint.responseMimeType);
  const portableSchema =
    asRecord(convertGeminiSchemaToJsonSchema(hint.responseJsonSchema)) ??
    asRecord(convertGeminiSchemaToJsonSchema(hint.responseSchema));
  if (baseMime === "text/x.enum") {
    const values = portableSchema?.enum;
    if (Array.isArray(values) && values.length > 0) {
      return `You must respond ONLY with one of these exact allowed values, with no extra text, quotes, or formatting: ${values.map((v) => String(v)).join(", ")}.`;
    }
    const schemaJson = portableSchema ? stringifySchema(portableSchema) : null;
    if (schemaJson) {
      return `You must respond ONLY with one exact enum value matching this schema, with no extra text, quotes, or formatting:\n${schemaJson}`;
    }
    return "You must respond ONLY with a single exact enum value, with no extra text, quotes, or formatting.";
  }
  if (!portableSchema) return null;
  if (!baseMime || baseMime === "application/json") return formatJsonSchemaGuidance(portableSchema);
  const schemaJson = stringifySchema(portableSchema);
  if (!schemaJson) return null;
  return `You must respond ONLY with content of MIME type ${baseMime} that conforms to this schema (no markdown fences, no commentary):\n${schemaJson}`;
}

/**
 * JSON mode guidance for a MIME-only `application/json` request. Gemini's JSON mode
 * also allows arrays and scalars, so it never says "JSON object".
 */
export const GEMINI_JSON_MODE_GUIDANCE = "Respond ONLY with valid JSON.";

// "gemini-cli" is a registry format id, not a FORMATS member.
const GEMINI_FAMILY_TARGET_FORMATS = new Set<string>([
  FORMATS.GEMINI,
  FORMATS.ANTIGRAVITY,
  "gemini-cli",
]);

/** Gemini-family egress reads the native hints itself and needs no prompt guidance. */
export function isGeminiFamilyTargetFormat(targetFormat: unknown): boolean {
  return typeof targetFormat === "string" && GEMINI_FAMILY_TARGET_FORMATS.has(targetFormat);
}

const TEXT_PART_TYPES = new Set(["text", "input_text", "output_text"]);

/**
 * Text of every message in any role: string content plus text / input_text /
 * output_text parts. Image, file, and audio parts are skipped, so base64 payloads
 * never count as text. Any role is scanned because normalizeRoles() can fold
 * system guidance into the first user turn.
 */
function messageTexts(messages: unknown): string[] {
  if (!Array.isArray(messages)) return [];
  const texts: string[] = [];
  for (const message of messages) {
    const content = asRecord(message)?.content;
    if (typeof content === "string") texts.push(content);
    else if (Array.isArray(content)) {
      for (const part of content) {
        const rec = asRecord(part);
        if (rec && TEXT_PART_TYPES.has(String(rec.type)) && typeof rec.text === "string") {
          texts.push(rec.text);
        }
      }
    }
  }
  return texts;
}

/** Whether any message text says "json" (case-insensitive), as OpenAI JSON mode requires. */
export function messagesMentionJson(messages: unknown): boolean {
  return messageTexts(messages).some((text) => /json/i.test(text));
}

/** Whether any message text, in any role, already contains `guidance`. */
export function messagesContainGuidance(messages: unknown, guidance: string): boolean {
  return messageTexts(messages).some((text) => text.includes(guidance));
}

/**
 * Append `guidance` to the first `system` message, or prepend a new one if there is
 * none. Non-mutating: copies the body, the messages array, and the system message.
 */
function injectSystemGuidance<T>(record: JsonRecord, guidance: string): T {
  const source = Array.isArray(record.messages) ? record.messages : [];
  const sysIdx = source.findIndex((msg) => asRecord(msg)?.role === "system");
  if (sysIdx === -1) {
    return { ...record, messages: [{ role: "system", content: guidance }, ...source] } as T;
  }
  const messages = [...source];
  const sysMsg = asRecord(messages[sysIdx]) ?? {};
  let content: unknown = guidance;
  if (typeof sysMsg.content === "string") {
    content = sysMsg.content.trim() ? `${sysMsg.content}\n\n${guidance}` : guidance;
  } else if (Array.isArray(sysMsg.content)) {
    const text = sysMsg.content.length > 0 ? `\n\n${guidance}` : guidance;
    content = [...sysMsg.content, { type: "text", text }];
  }
  messages[sysIdx] = { ...sysMsg, content };
  return { ...record, messages } as T;
}

export type GeminiV1betaHintOptions = {
  /** Inline a portable `response_format` as guidance (targets that drop it, e.g. Kiro). */
  inlinePortableResponseFormat?: boolean;
};

/** Portable `json_schema` / `json_object` as system guidance; `text` and unknown types add nothing. */
function inlinePortableResponseFormat<T>(body: T, record: JsonRecord): T {
  const rf = asRecord(record.response_format);
  if (rf?.type === "json_schema") {
    const schema = asRecord(asRecord(rf.json_schema)?.schema) ?? asRecord(rf.schema);
    const guidance = schema ? formatJsonSchemaGuidance(schema) : null;
    if (!guidance || messagesContainGuidance(record.messages, guidance)) return body;
    return injectSystemGuidance<T>(record, guidance);
  }
  if (rf?.type === "json_object") {
    if (messagesContainGuidance(record.messages, GEMINI_JSON_MODE_GUIDANCE)) return body;
    return injectSystemGuidance<T>(record, GEMINI_JSON_MODE_GUIDANCE);
  }
  return body;
}

/**
 * Native response formats the portable `response_format` cannot fully express reach
 * non-Gemini targets as system guidance. Every non-Gemini translator maps `system`
 * to its own system slot (instructions, Claude `system`, Cursor / Kiro system turns).
 *
 * - With no portable `response_format` (non-object schema roots, `text/x.enum`,
 *   non-JSON MIME types with a schema), the guidance describes the format.
 * - A MIME-only `application/json` request maps to `json_object`. OpenAI Chat and
 *   Responses reject that with HTTP 400 unless some message mentions "json", and
 *   Kiro ignores `response_format` entirely. So when no message text mentions json,
 *   the request gets GEMINI_JSON_MODE_GUIDANCE.
 *
 * - With `inlinePortableResponseFormat` (targets with no `response_format` on the wire,
 *   i.e. Kiro), any portable `json_schema` / `json_object` becomes the guidance itself,
 *   hint or not: the schema, or GEMINI_JSON_MODE_GUIDANCE even when a message already
 *   mentions json, since nothing upstream enforces JSON mode.
 *
 * Non-mutating and idempotent: returns `body` itself when there is nothing to add.
 * Guidance found in any role counts, including guidance normalizeRoles() folded
 * into a user turn.
 */
export function applyGeminiResponseFormatFallbackForNonGemini<T>(
  body: T,
  options?: GeminiV1betaHintOptions
): T {
  const record = asRecord(body);
  if (!record || !Array.isArray(record.messages)) return body;
  const hasResponseFormat = record.response_format !== undefined && record.response_format !== null;
  if (hasResponseFormat && options?.inlinePortableResponseFormat === true) {
    return inlinePortableResponseFormat<T>(body, record);
  }
  const hint = readGeminiResponseFormatHint(body);
  if (!hint) return body;
  const hasSchema = hint.responseSchema !== undefined || hint.responseJsonSchema !== undefined;
  const baseMime = normalizeBaseMimeType(hint.responseMimeType);
  if (hasResponseFormat) {
    const jsonMode =
      !hasSchema &&
      baseMime === "application/json" &&
      asRecord(record.response_format)?.type === "json_object";
    if (!jsonMode || messagesMentionJson(record.messages)) return body;
    return injectSystemGuidance<T>(record, GEMINI_JSON_MODE_GUIDANCE);
  }
  if (!hasSchema && baseMime !== "text/x.enum") return body;
  const guidance = buildResponseFormatGuidance(hint);
  if (!guidance || messagesContainGuidance(record.messages, guidance)) return body;
  return injectSystemGuidance<T>(record, guidance);
}

/** Every native /v1beta hint a non-Gemini target must honor (allowlist + format). */
export function applyGeminiV1betaHintsForNonGemini<T>(
  body: T,
  options?: GeminiV1betaHintOptions
): T {
  return applyGeminiResponseFormatFallbackForNonGemini(
    applyGeminiToolAllowlistForNonGemini(body),
    options
  );
}

/**
 * Gemini sampling fields carried as portable OpenAI params: `n: 1` → candidateCount,
 * `seed`, `presence_penalty` → presencePenalty, `frequency_penalty` → frequencyPenalty.
 * `n > 1` is never forwarded as candidateCount (see below); OpenAI-compatible
 * targets still receive it as `n`.
 */
export function buildGeminiSamplingConfig(body: unknown): JsonRecord {
  const record = asRecord(body) ?? {};
  const out: JsonRecord = {};
  // Gemini, Antigravity and Gemini CLI response decoders (streaming and buffered
  // SSE) only read candidates[0]. Asking upstream for candidateCount > 1 would bill
  // extra candidates and drop or interleave candidates 1..n-1, so only forward 1.
  if (record.n === 1) out.candidateCount = 1;
  const seed = finiteNumber(record.seed);
  if (seed !== undefined && Number.isInteger(seed)) out.seed = seed;
  const presence = finiteNumber(record.presence_penalty);
  if (presence !== undefined) out.presencePenalty = presence;
  const frequency = finiteNumber(record.frequency_penalty);
  if (frequency !== undefined) out.frequencyPenalty = frequency;
  return out;
}

/** Fields the Antigravity Cloud Code Claude endpoint does not accept. */
const ANTIGRAVITY_CLAUDE_UNSUPPORTED_SAMPLING = [
  "candidateCount",
  "presencePenalty",
  "frequencyPenalty",
  "seed",
];

export function stripAntigravityClaudeUnsupportedSampling(generationConfig: unknown): void {
  const record = asRecord(generationConfig);
  if (!record) return;
  for (const key of ANTIGRAVITY_CLAUDE_UNSUPPORTED_SAMPLING) delete record[key];
}

/** Exact Gemini response-format fields from the hint (verbatim, no schema cleaning). */
export function buildGeminiResponseFormatFromHint(body: unknown): JsonRecord | null {
  const hint = readGeminiResponseFormatHint(body);
  if (!hint) return null;
  const out: JsonRecord = {};
  if (hint.responseMimeType) out.responseMimeType = hint.responseMimeType;
  if (hint.responseSchema !== undefined) out.responseSchema = hint.responseSchema;
  if (hint.responseJsonSchema !== undefined) out.responseJsonSchema = hint.responseJsonSchema;
  if (!out.responseMimeType && (out.responseSchema || out.responseJsonSchema)) {
    out.responseMimeType = "application/json";
  }
  return out;
}
