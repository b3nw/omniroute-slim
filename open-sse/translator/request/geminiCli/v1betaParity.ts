// /v1beta (agy / @google/genai) parity helpers for the Gemini CLI request
// translator: OpenAI content parts → Gemini parts (images, files, audio, file
// URIs), and the generationConfig / toolConfig fields that geminiCli.ts used to
// drop (stop, topK, candidateCount/seed/penalties, response format, exact
// thinkingConfig). Kept out of geminiCli.ts, which sits above the file-size cap.
//
// The shared pre-executor boundary (prepareUpstreamBody) keeps the four Gemini
// v1beta hints for the gemini-cli target so this translator sees the exact values;
// every hint still has a portable fallback (stop, response_format, n/seed/penalties,
// reasoning_effort, tool_choice) for bodies that arrive without them.

import { parseDataUri } from "../../helpers/dataUri.ts";
import { cleanJSONSchemaForAntigravity } from "../../helpers/geminiHelper.ts";
import { adaptGeminiThinkingHint } from "../../helpers/geminiThinkingAdaptation.ts";
import {
  buildGeminiResponseFormatFromHint,
  buildGeminiSamplingConfig,
  readGeminiThinkingHint,
  readGeminiTopKHint,
} from "../../helpers/geminiV1betaHints.ts";
import { readBlockThoughtSignature } from "../../helpers/internalContentMetadata.ts";

type JsonRecord = Record<string, unknown>;

function asRecord(value: unknown): JsonRecord | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonRecord) : null;
}

function trimmedMime(mime: unknown): string {
  return typeof mime === "string" ? mime.trim() : "";
}

/** URIs Gemini can fetch itself: http(s), Cloud Storage and Files API resources. */
export function isGeminiFileUri(url: string): boolean {
  return /^(?:https?|gs):\/\//i.test(url) || /^files\/[\w-]+$/.test(url);
}

function mediaPart(url: string, mimeType: unknown, fallbackMime: string): JsonRecord | null {
  const explicitMime = trimmedMime(mimeType);
  const inline = parseDataUri(url);
  if (inline) {
    const mime = inline.mimeType || explicitMime || fallbackMime;
    return { inlineData: { mimeType: mime, data: inline.data } };
  }
  if (!isGeminiFileUri(url)) return null;
  return { fileData: { mimeType: explicitMime || fallbackMime, fileUri: url } };
}

function urlOf(value: unknown): string {
  if (typeof value === "string") return value;
  const url = asRecord(value)?.url;
  return typeof url === "string" ? url : "";
}

function contentItemToPart(item: JsonRecord): JsonRecord | null {
  const mimeType = item.mime_type ?? item.mimeType;
  if (item.type === "image_url") {
    return mediaPart(urlOf(item.image_url), mimeType, "image/png");
  }
  if (item.type === "file_url") {
    return mediaPart(urlOf(item.file_url), mimeType, "application/octet-stream");
  }
  if (item.type === "file") {
    const file = asRecord(item.file) ?? {};
    const raw = file.file_data ?? file.url ?? file.file_url;
    const url = typeof raw === "string" ? raw : "";
    return mediaPart(url, mimeType ?? file.mime_type, "application/pdf");
  }
  if (item.type === "input_audio" || item.type === "audio") {
    const audio = asRecord(item.input_audio ?? item.audio) ?? {};
    if (typeof audio.data !== "string" || !audio.data) return null;
    const format = typeof audio.format === "string" && audio.format ? audio.format : "wav";
    const inline = parseDataUri(audio.data);
    // A data URI's own MIME wins; otherwise prefer the caller's exact MIME recorded by
    // the /v1beta ingress over the format.
    const formatMime = format === "mp3" ? "audio/mpeg" : `audio/${format}`;
    return {
      inlineData: {
        mimeType: inline?.mimeType || trimmedMime(mimeType) || formatMime,
        data: inline ? inline.data : audio.data,
      },
    };
  }
  const nativeInline = asRecord(item.inlineData ?? item.inline_data);
  if (nativeInline && typeof nativeInline.data === "string") {
    const inline = parseDataUri(nativeInline.data);
    const explicitMime = trimmedMime(nativeInline.mimeType ?? nativeInline.mime_type);
    return {
      inlineData: {
        mimeType: inline?.mimeType || explicitMime || "application/octet-stream",
        data: inline ? inline.data : nativeInline.data,
      },
    };
  }
  const nativeFile = asRecord(item.fileData ?? item.file_data);
  const fileUri = nativeFile?.fileUri ?? nativeFile?.file_uri;
  if (typeof fileUri === "string" && fileUri) {
    const mime = nativeFile?.mimeType ?? nativeFile?.mime_type;
    return { fileData: { ...(mime ? { mimeType: mime } : {}), fileUri } };
  }
  return null;
}

export function parseContentParts(content: unknown): Array<Record<string, unknown>> {
  const parts: Array<Record<string, unknown>> = [];
  if (typeof content === "string") {
    if (content) {
      parts.push({ text: content });
    }
    return parts;
  }

  if (!Array.isArray(content)) return parts;

  for (const item of content) {
    if (!item || typeof item !== "object") continue;
    const itemObj = item as Record<string, unknown>;

    if (itemObj.type === "text" || typeof itemObj.text === "string") {
      const text = typeof itemObj.text === "string" ? itemObj.text : "";
      if (text) {
        parts.push({ text });
      }
      continue;
    }

    const part = contentItemToPart(itemObj);
    // A signed media part (Gemini 3 image editing) keeps its own thoughtSignature.
    const signature = part ? readBlockThoughtSignature(itemObj) : undefined;
    if (part) parts.push(signature ? { ...part, thoughtSignature: signature } : part);
  }

  return parts;
}

/**
 * Assistant turn parts: a signed thought (the /v1beta ingress keeps it as
 * reasoning_content + reasoning_signature) is replayed first with its signature;
 * unsigned reasoning stays dropped as before.
 */
export function parseAssistantContentParts(msg: JsonRecord): Array<Record<string, unknown>> {
  const parts = parseContentParts(msg.content);
  const reasoning = msg.reasoning_content;
  const signature = msg.reasoning_signature;
  if (typeof reasoning === "string" && reasoning && typeof signature === "string" && signature) {
    parts.unshift({ thought: true, text: reasoning, thoughtSignature: signature });
  }
  return parts;
}

/**
 * Exact client thinkingConfig (from the hint) adapted to the target model by the shared
 * adaptGeminiThinkingHint (same as openai-to-gemini's resolveV1betaThinkingConfig):
 * non-thinking models get none, budget-only models a capped budget, Gemini 3+ the level.
 */
export function readGeminiCliThinkingHint(
  payload: JsonRecord,
  model: string
): JsonRecord | undefined {
  const hint = readGeminiThinkingHint(payload);
  return (hint && adaptGeminiThinkingHint(model, hint)) || undefined;
}

function portableResponseFormat(request: JsonRecord): JsonRecord | null {
  const format = asRecord(request.response_format);
  if (!format) return null;
  if (format.type === "json_schema") {
    const jsonSchema = asRecord(format.json_schema);
    const schema = jsonSchema?.schema ?? jsonSchema;
    return {
      responseMimeType: "application/json",
      ...(asRecord(schema)
        ? { responseSchema: cleanJSONSchemaForAntigravity(schema, { preserveNullable: true }) }
        : {}),
    };
  }
  if (format.type === "json_object") return { responseMimeType: "application/json" };
  if (format.type === "text") return { responseMimeType: "text/plain" };
  return null;
}

/**
 * Apply stop → stopSequences, topK (hint wins over request.top_k), candidateCount,
 * seed, penalties and the response format onto the Gemini CLI generationConfig.
 * candidateCount is only ever 1 (the Gemini CLI response decoder is single-candidate).
 */
export function applyGeminiCliV1betaConfig(genConfig: JsonRecord, request: JsonRecord): void {
  const topK = readGeminiTopKHint(request);
  if (topK !== undefined) genConfig.topK = topK;
  const stop = request.stop;
  if (typeof stop === "string" && stop) genConfig.stopSequences = [stop];
  else if (Array.isArray(stop)) {
    const sequences = stop.filter((value): value is string => typeof value === "string" && !!value);
    if (sequences.length > 0) genConfig.stopSequences = sequences;
  }
  Object.assign(genConfig, buildGeminiSamplingConfig(request));
  const format = buildGeminiResponseFormatFromHint(request) ?? portableResponseFormat(request);
  if (format) Object.assign(genConfig, format);
}
