/**
 * Convert a native Gemini `generateContent` request body into the internal
 * OpenAI Chat Completions shape consumed by `handleChat`.
 *
 * Extracted from the route handler so the (pure) conversion can be unit-tested
 * without importing the full chat-handler graph (which keeps timers alive and
 * hangs the node:test runner). See feature #6222.
 *
 * Tool/function calling is preserved in the request direction:
 *   - `tools[].functionDeclarations` → OpenAI `tools[{type:"function",...}]`
 *   - prior `functionCall` parts       → assistant `tool_calls` (with thoughtSignature)
 *   - `functionResponse` parts         → `tool`-role messages (emitted first; the
 *     other parts of the same content become their own message, deferred until
 *     every parallel tool response of the round is out so `tool` stays contiguous)
 *
 * Multi-turn parity for thinking models: `thought: true` parts become
 * `reasoning_content` (+ `reasoning_signature`), never visible content, and
 * `inlineData` / `fileData` parts become OpenAI image/file content parts (a signed one
 * keeps its own `thought_signature`, stripped by every non-Gemini egress).
 * generationConfig / toolConfig mapping lives in ./geminiRequestConfig.ts.
 *
 * Mirrors the shapes already used by the request translator
 * `open-sse/translator/request/gemini-to-openai.ts`.
 */

import { normalizeBaseMimeType } from "@omniroute/open-sse/translator/helpers/dataUri.ts";
import { createGeminiToolCallIdPairing } from "@omniroute/open-sse/translator/helpers/geminiToolCallIds.ts";
import { convertGeminiSchemaToJsonSchema } from "@omniroute/open-sse/translator/helpers/geminiSchemaToJsonSchema.ts";
import { GEMINI_V1BETA_TOOLS_HINT } from "@omniroute/open-sse/translator/helpers/geminiV1betaHints.ts";
import { applyGeminiGenerationConfig, applyGeminiToolConfig } from "./geminiRequestConfig";

interface GeminiFunctionCall {
  name?: string;
  args?: Record<string, unknown>;
  id?: string;
}

interface GeminiFunctionResponse {
  name?: string;
  id?: string;
  response?: unknown;
}

interface GeminiPart {
  text?: string | null;
  thought?: boolean;
  thoughtSignature?: string;
  thought_signature?: string;
  functionCall?: GeminiFunctionCall;
  functionResponse?: GeminiFunctionResponse;
  [key: string]: unknown;
}

interface GeminiContent {
  role?: string | null;
  parts?: GeminiPart[] | null;
}

interface GeminiTool {
  functionDeclarations?: Array<{
    name?: string;
    description?: string;
    parameters?: unknown;
    parametersJsonSchema?: unknown;
  }>;
}

interface GeminiGenerateBody {
  systemInstruction?: string | GeminiContent | null;
  system_instruction?: string | GeminiContent | null;
  contents?: GeminiContent[];
  tools?: GeminiTool[];
  toolConfig?: unknown;
  tool_config?: unknown;
  generationConfig?: Record<string, unknown> | null;
  generation_config?: Record<string, unknown> | null;
}

type InternalContentPart = Record<string, unknown>;

interface InternalToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
  thoughtSignature?: string;
}

interface InternalMessage {
  role: string;
  content?: string | InternalContentPart[] | null;
  reasoning_content?: string;
  reasoning_signature?: string;
  tool_calls?: InternalToolCall[];
  tool_call_id?: string;
  name?: string;
}

interface InternalTool {
  type: "function";
  function: { name: string; description: string; parameters: unknown };
}

export interface InternalChatBody {
  model: string;
  messages: InternalMessage[];
  stream: boolean;
  max_tokens?: number;
  temperature?: number;
  top_p?: number;
  tools?: InternalTool[];
  [key: string]: unknown;
}

let toolCallSeq = 0;

function newToolCallId(): string {
  toolCallSeq += 1;
  return `call_${Date.now()}_${toolCallSeq}_${Math.random().toString(36).slice(2, 8)}`;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function partSignature(part: GeminiPart): string | undefined {
  const sig = part.thoughtSignature ?? part.thought_signature;
  return typeof sig === "string" && sig ? sig : undefined;
}

/** Inline audio MIME (base type, lowercase) → OpenAI `input_audio.format`. */
const INPUT_AUDIO_FORMATS = new Map<string, "wav" | "mp3">([
  ["audio/wav", "wav"],
  ["audio/x-wav", "wav"],
  ["audio/wave", "wav"],
  ["audio/mpeg", "mp3"],
  ["audio/mp3", "mp3"],
]);

/**
 * `inlineData` / `fileData` → OpenAI content part. Inline and HTTP(S) images become
 * `image_url` (the remote image keeps `mime_type` for Gemini-family round-trips;
 * every non-Gemini egress strips it), inline WAV / MP3 becomes `input_audio`
 * (keeping `mime_type` the same way); everything else is a file / file_url part.
 */
function convertMediaPart(part: GeminiPart): InternalContentPart | null {
  const inline = asRecord(part.inlineData ?? part.inline_data);
  if (inline && typeof inline.data === "string" && inline.data) {
    const mime = inline.mimeType ?? inline.mime_type;
    const mimeType =
      typeof mime === "string" && mime.trim() ? mime.trim() : "application/octet-stream";
    const dataUri = `data:${mimeType};base64,${inline.data}`;
    // The caller's (trimmed) MIME stays verbatim in the data URI / `mime_type` (Gemini-family
    // round-trips); egress that needs canonical casing (Anthropic, Kiro) lowercases it.
    const baseMime = normalizeBaseMimeType(mimeType);
    if (baseMime.startsWith("image/")) {
      return { type: "image_url", image_url: { url: dataUri } };
    }
    // OpenAI `input_audio.format` only accepts wav / mp3; other audio stays a file.
    const audioFormat = INPUT_AUDIO_FORMATS.get(baseMime);
    if (audioFormat) {
      return {
        type: "input_audio",
        input_audio: { data: inline.data, format: audioFormat },
        mime_type: mimeType,
      };
    }
    return { type: "file", file: { file_data: dataUri }, mime_type: mimeType };
  }
  const file = asRecord(part.fileData ?? part.file_data);
  const fileUri = file?.fileUri ?? file?.file_uri;
  if (file && typeof fileUri === "string" && fileUri) {
    const mime = file.mimeType ?? file.mime_type;
    const trimmedMime = typeof mime === "string" ? mime.trim() : "";
    if (/^https?:\/\//i.test(fileUri) && normalizeBaseMimeType(trimmedMime).startsWith("image/")) {
      return { type: "image_url", image_url: { url: fileUri }, mime_type: trimmedMime };
    }
    return {
      type: "file_url",
      file_url: { url: fileUri },
      ...(trimmedMime ? { mime_type: trimmedMime } : {}),
    };
  }
  return null;
}

/** Visible text in input order; a run of text parts not separated by media is merged. */
function appendOrderedText(ordered: InternalContentPart[], text: string): void {
  if (!text) return;
  const last = ordered[ordered.length - 1];
  if (last?.type === "text") last.text = `${last.text}\n${text}`;
  else ordered.push({ type: "text", text });
}

/**
 * Object responses unwrap a `result` field; anything else (string, number, array,
 * null) is forwarded as-is instead of throwing on the `in` operator.
 */
function functionResponsePayload(response: unknown): unknown {
  const record = asRecord(response);
  if (record) return "result" in record ? record.result : record;
  return response ?? {};
}

function toolMessagesFor(
  parts: GeminiPart[],
  toolCallIds: ReturnType<typeof createGeminiToolCallIdPairing>
): InternalMessage[] {
  const messages: InternalMessage[] = [];
  for (const part of parts) {
    const fr = asRecord(
      part.functionResponse ?? part.function_response
    ) as GeminiFunctionResponse | null;
    if (!fr) continue;
    const message: InternalMessage = {
      role: "tool",
      tool_call_id: toolCallIds.responseId(fr),
      content: JSON.stringify(functionResponsePayload(fr.response) ?? {}),
    };
    if (typeof fr.name === "string" && fr.name) message.name = fr.name;
    messages.push(message);
  }
  return messages;
}

interface ConvertedContent {
  toolMessages: InternalMessage[];
  extraMessage: InternalMessage | null;
}

/**
 * Convert a single Gemini `content` entry into internal messages.
 *
 * `functionResponse` parts become `toolMessages` (tool results must directly follow
 * the assistant tool_calls turn they answer). Every other part of the same content —
 * text, thoughts, media, functionCall — is kept in one `extraMessage` instead of
 * being dropped; the caller decides where it goes (see convertGeminiToInternal).
 */
function convertContent(
  content: GeminiContent,
  toolCallIds: ReturnType<typeof createGeminiToolCallIdPairing>
): ConvertedContent {
  if (!content.parts || !Array.isArray(content.parts)) {
    return { toolMessages: [], extraMessage: null };
  }
  const parts = content.parts.filter((part): part is GeminiPart => !!asRecord(part));

  const toolMessages = toolMessagesFor(parts, toolCallIds);

  const textSegments: string[] = [];
  const reasoningSegments: string[] = [];
  // Text and media in input order, so captions stay next to the image they describe.
  const orderedParts: InternalContentPart[] = [];
  let hasMedia = false;
  const toolCalls: InternalToolCall[] = [];
  let reasoningSignature: string | undefined;
  let pendingSignature: string | undefined;
  let hasOtherParts = false;

  for (const part of parts) {
    if (part.functionResponse || part.function_response) continue;
    const signature = partSignature(part);
    const fc = asRecord(part.functionCall ?? part.function_call) as GeminiFunctionCall | null;

    if (fc) {
      hasOtherParts = true;
      const toolCall: InternalToolCall = {
        id: toolCallIds.callId(fc),
        type: "function",
        function: { name: fc.name || "", arguments: JSON.stringify(fc.args || {}) },
      };
      const sig = signature ?? pendingSignature;
      if (sig) toolCall.thoughtSignature = sig;
      pendingSignature = undefined;
      toolCalls.push(toolCall);
      continue;
    }

    if (part.thought === true) {
      hasOtherParts = true;
      if (typeof part.text === "string" && part.text) reasoningSegments.push(part.text);
      // A signed thought also signs the signature-less functionCall that follows it.
      if (signature) {
        reasoningSignature = signature;
        pendingSignature = signature;
      }
      continue;
    }

    if (typeof part.text === "string") {
      hasOtherParts = true;
      textSegments.push(part.text);
      appendOrderedText(orderedParts, part.text);
      if (signature) pendingSignature = signature;
      continue;
    }

    const media = convertMediaPart(part);
    if (media) {
      hasOtherParts = true;
      hasMedia = true;
      // A signed media part (Gemini 3 image editing) keeps its signature on that exact
      // block for Gemini-family egress; it signs neither the turn nor a later call.
      orderedParts.push(signature ? { ...media, thought_signature: signature } : media);
      continue;
    }

    // Standalone signature part (no text / call): carries the signature for the
    // functionCall that follows it.
    if (signature) pendingSignature = signature;
  }

  if (toolMessages.length > 0 && !hasOtherParts) return { toolMessages, extraMessage: null };

  const role = content.role === "model" || toolCalls.length > 0 ? "assistant" : "user";
  const text = textSegments.join("\n");
  const msg: InternalMessage = { role };
  if (hasMedia) {
    msg.content = orderedParts;
  } else if (text || toolCalls.length === 0) {
    msg.content = text;
  }
  if (reasoningSegments.length > 0) msg.reasoning_content = reasoningSegments.join("");
  const signature = reasoningSignature ?? (toolCalls.length === 0 ? pendingSignature : undefined);
  if (signature && role === "assistant") msg.reasoning_signature = signature;
  if (toolCalls.length > 0) msg.tool_calls = toolCalls;

  return { toolMessages, extraMessage: msg };
}

function startsToolCallRound(message: InternalMessage): boolean {
  return (
    message.role === "assistant" &&
    Array.isArray(message.tool_calls) &&
    message.tool_calls.length > 0
  );
}

/**
 * Emit content messages so each round's `tool` messages stay contiguous: extra
 * text/media sharing a content with a functionResponse is deferred until the next
 * content without tool responses (parallel calls may be answered across several
 * consecutive contents). An extra message that starts a new tool-call round flushes
 * the deferred ones and is emitted at once, so its responses follow it.
 */
function convertContents(contents: GeminiContent[], messages: InternalMessage[]): void {
  const toolCallIds = createGeminiToolCallIdPairing(newToolCallId);
  const deferredAfterToolResponses: InternalMessage[] = [];
  const flushDeferred = () => {
    messages.push(...deferredAfterToolResponses);
    deferredAfterToolResponses.length = 0;
  };
  for (const content of contents) {
    if (!asRecord(content)) continue;
    toolCallIds.beginContent(content);
    const { toolMessages, extraMessage } = convertContent(content, toolCallIds);
    if (toolMessages.length === 0) {
      flushDeferred();
      if (extraMessage) messages.push(extraMessage);
      continue;
    }
    messages.push(...toolMessages);
    if (!extraMessage) continue;
    if (startsToolCallRound(extraMessage)) {
      flushDeferred();
      messages.push(extraMessage);
    } else {
      deferredAfterToolResponses.push(extraMessage);
    }
  }
  flushDeferred();
}

function systemInstructionText(instruction: GeminiGenerateBody["systemInstruction"]): string {
  if (typeof instruction === "string") return instruction;
  const parts = asRecord(instruction)?.parts;
  if (!Array.isArray(parts)) return "";
  return parts
    .map((part) => {
      const text = asRecord(part)?.text;
      return typeof text === "string" ? text : "";
    })
    .join("\n");
}

/**
 * Convert Gemini request format to OpenAI/internal format.
 *
 * @param geminiBody parsed Gemini request body
 * @param model      resolved model string (e.g. "gemini/gemini-pro")
 * @param stream     whether to stream (derived from URL action suffix)
 */
export function convertGeminiToInternal(
  geminiBody: GeminiGenerateBody,
  model: string,
  stream: boolean
): InternalChatBody {
  const messages: InternalMessage[] = [];

  // Convert system instruction (string or { parts })
  const systemText = systemInstructionText(
    geminiBody.systemInstruction ?? geminiBody.system_instruction
  );
  if (systemText) {
    messages.push({ role: "system", content: systemText });
  }

  // Convert contents to messages (text + thoughts + media + tool calls + tool responses)
  if (Array.isArray(geminiBody.contents)) convertContents(geminiBody.contents, messages);

  const result: InternalChatBody = { model, messages, stream };
  applyGeminiGenerationConfig(result, geminiBody.generationConfig ?? geminiBody.generation_config);

  // Convert tool declarations → OpenAI tools. OpenAPI `parameters` become portable
  // JSON Schema (Gemini egress re-cleans it); `parametersJsonSchema` already is one.
  if (Array.isArray(geminiBody.tools)) {
    const tools: InternalTool[] = [];
    for (const tool of geminiBody.tools) {
      if (!tool || !Array.isArray(tool.functionDeclarations)) continue;
      for (const func of tool.functionDeclarations) {
        tools.push({
          type: "function",
          function: {
            name: func.name || "",
            description: func.description || "",
            parameters: convertGeminiSchemaToJsonSchema(func.parameters) ??
              func.parametersJsonSchema ?? { type: "object", properties: {} },
          },
        });
      }
    }
    if (tools.length > 0) {
      result.tools = tools;
      // Gemini-family egress turns the converted null unions back into `nullable: true`.
      result[GEMINI_V1BETA_TOOLS_HINT] = true;
    }
  }

  applyGeminiToolConfig(result, geminiBody.toolConfig ?? geminiBody.tool_config);

  return result;
}
