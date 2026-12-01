/**
 * Convert an OpenAI Chat Completions stream/response into the Gemini
 * `:streamGenerateContent` / `:generateContent` shape used by the
 * `@google/genai` SDK.
 *
 * Why this exists
 * ---------------
 * The `/v1beta/models/{model}:streamGenerateContent` route delegates the
 * actual LLM call to `handleChat`, which always returns OpenAI-format SSE:
 *
 *   data: {"choices":[{"delta":{"content":"Hi"},"finish_reason":null}],...}
 *   data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{...},...}
 *   data: [DONE]
 *
 * `@google/genai` expects Gemini SSE, which has a different chunk shape
 * AND no terminal sentinel — the stream simply closes:
 *
 *   data: {"candidates":[{"content":{"role":"model","parts":[{"text":"Hi"}]},"index":0}]}
 *   data: {"candidates":[{"content":{"role":"model","parts":[{"text":""}]},
 *            "finishReason":"STOP","index":0}],"usageMetadata":{...},"modelVersion":"..."}
 *   (stream closes — no [DONE])
 *
 * Forwarding the raw OpenAI SSE to the Gemini SDK made it crash with
 * `SyntaxError: Unexpected token 'D', "[DONE]" is not valid JSON`, because
 * the SDK tries to `JSON.parse("[DONE]")`.
 *
 * Ported from upstream decolua/9router#225 by @SteelMorgan.
 */

import { sanitizeErrorMessage } from "@omniroute/open-sse/utils/error";

/** Map OpenAI finish_reason → Gemini finishReason */
export const OPENAI_TO_GEMINI_FINISH_REASON: Record<string, string> = {
  stop: "STOP",
  length: "MAX_TOKENS",
  tool_calls: "STOP",
  content_filter: "SAFETY",
};

interface OpenAIToolCallDelta {
  index?: number;
  id?: string;
  type?: string;
  function?: { name?: string; arguments?: string };
  thought_signature?: string;
  thoughtSignature?: string;
}

/** Reasoning fields that can carry a Gemini thought signature through the OpenAI pivot. */
interface OpenAIReasoningSignatureFields {
  reasoning_signature?: string | null;
  reasoning_details?: unknown;
}

interface OpenAIChoiceDelta extends OpenAIReasoningSignatureFields {
  content?: string | null;
  reasoning_content?: string | null;
  role?: string;
  tool_calls?: OpenAIToolCallDelta[];
}

interface OpenAIChoice {
  index?: number;
  delta?: OpenAIChoiceDelta;
  finish_reason?: string | null;
}

interface OpenAIUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  prompt_tokens_details?: {
    cached_tokens?: number;
  };
  completion_tokens_details?: {
    reasoning_tokens?: number;
  };
}

interface OpenAIStreamChunk {
  choices?: OpenAIChoice[];
  usage?: OpenAIUsage | null;
  model?: string;
}

interface GeminiFunctionCall {
  id?: string;
  name: string;
  args: Record<string, unknown>;
}

interface GeminiFunctionResponse {
  name: string;
  response: Record<string, unknown>;
}

interface GeminiPart {
  text?: string;
  thought?: boolean;
  thoughtSignature?: string;
  functionCall?: GeminiFunctionCall;
  functionResponse?: GeminiFunctionResponse;
}

/** Response-shaping options derived from the client's Gemini request. */
export interface GeminiResponseOptions {
  /**
   * The request's `generationConfig.thinkingConfig.includeThoughts`. `false`
   * suppresses `thought: true` parts; `undefined`/`true` keep them.
   */
  includeThoughts?: boolean;
}

/**
 * Per-stream mutable accumulator for OpenAI streamed tool calls. OpenAI emits
 * a tool call's `arguments` as partial JSON fragments across several delta
 * chunks, keyed by `index`; we buffer them here and flush a complete
 * `functionCall` part once that choice's `finish_reason` arrives. Accumulators
 * are kept per choice index, since `candidateCount > 1` (OpenAI `n`) streams
 * several choices whose tool calls all start at `index: 0`.
 */
export interface GeminiToolCallState {
  toolCallAccum?: Record<number, Record<number, ToolCallAccumEntry>>;
  usageEmitted?: boolean;
}

interface ToolCallAccumEntry {
  id: string;
  name: string;
  arguments: string;
  thoughtSignature?: string;
}

interface GeminiCandidate {
  content: { role: "model"; parts: GeminiPart[] };
  index: number;
  finishReason?: string;
}

interface GeminiUsageMetadata {
  promptTokenCount: number;
  candidatesTokenCount: number;
  totalTokenCount: number;
  thoughtsTokenCount?: number;
  cachedContentTokenCount?: number;
}

interface GeminiStreamChunk {
  candidates?: GeminiCandidate[];
  usageMetadata?: GeminiUsageMetadata;
  modelVersion?: string;
}

/**
 * OpenAI usage → Gemini usageMetadata. OpenAI's completion_tokens INCLUDES the
 * reasoning tokens, while Gemini reports them separately (thoughtsTokenCount), so
 * candidatesTokenCount is completion minus reasoning; cached prompt tokens map to
 * cachedContentTokenCount.
 */
export function openAIUsageToGeminiUsageMetadata(u: OpenAIUsage): GeminiUsageMetadata {
  const reasoningTokens = u.completion_tokens_details?.reasoning_tokens || 0;
  const usageMetadata: GeminiUsageMetadata = {
    promptTokenCount: u.prompt_tokens || 0,
    candidatesTokenCount: Math.max(0, (u.completion_tokens || 0) - reasoningTokens),
    totalTokenCount: u.total_tokens || 0,
  };
  if (reasoningTokens) {
    usageMetadata.thoughtsTokenCount = reasoningTokens;
  }
  const cachedTokens = u.prompt_tokens_details?.cached_tokens;
  if (cachedTokens) {
    usageMetadata.cachedContentTokenCount = cachedTokens;
  }
  return usageMetadata;
}

/** Thought signature carried on reasoning_signature or a reasoning_details item. */
function readReasoningSignature(source: OpenAIReasoningSignatureFields): string | undefined {
  if (typeof source.reasoning_signature === "string" && source.reasoning_signature) {
    return source.reasoning_signature;
  }
  if (!Array.isArray(source.reasoning_details)) return undefined;
  for (const detail of source.reasoning_details) {
    const sig = (detail as { signature?: unknown } | null)?.signature;
    if (typeof sig === "string" && sig) return sig;
  }
  return undefined;
}

function readToolCallSignature(tc: OpenAIToolCallDelta): string | undefined {
  const sig = tc.thought_signature ?? tc.thoughtSignature;
  return typeof sig === "string" && sig ? sig : undefined;
}

function buildThoughtPart(text: string, source: OpenAIReasoningSignatureFields): GeminiPart {
  const signature = readReasoningSignature(source);
  return { text, thought: true, ...(signature ? { thoughtSignature: signature } : {}) };
}

function buildFunctionCallPart(
  id: string | undefined,
  name: string,
  rawArguments: string | undefined,
  thoughtSignature: string | undefined
): GeminiPart {
  let args: Record<string, unknown> = {};
  try {
    args = JSON.parse(rawArguments || "{}") as Record<string, unknown>;
  } catch {
    args = {};
  }
  // The id lets the client echo it back, so the next turn's functionCall matches
  // the thought signature cached for that tool call id.
  return {
    ...(thoughtSignature ? { thoughtSignature } : {}),
    functionCall: { ...(id ? { id } : {}), name, args },
  };
}

/**
 * One streamed OpenAI choice → its Gemini candidate (`index` = the choice index).
 * Returns `null` for a pure role-only delta (no content, no finish_reason).
 */
function streamChoiceToCandidate(
  choice: OpenAIChoice,
  choiceIndex: number,
  state: GeminiToolCallState | undefined,
  options: GeminiResponseOptions
): GeminiCandidate | null {
  const delta: OpenAIChoiceDelta = choice.delta || {};

  const parts: GeminiPart[] = [];
  if (delta.reasoning_content && options.includeThoughts !== false) {
    parts.push(buildThoughtPart(String(delta.reasoning_content), delta));
  }
  if (delta.content) {
    parts.push({ text: String(delta.content) });
  }

  // Accumulate streamed tool-call fragments (OpenAI streams partial JSON
  // `arguments` across chunks, keyed by index) under this choice only. Requires a
  // caller-supplied per-stream `state`; nothing is emitted until finish_reason arrives.
  if (state && Array.isArray(delta.tool_calls)) {
    const accum = ((state.toolCallAccum ??= {})[choiceIndex] ??= {});
    for (const tc of delta.tool_calls) {
      const idx = tc.index ?? 0;
      const entry = (accum[idx] ??= { id: "", name: "", arguments: "" });
      if (tc.id) entry.id = tc.id;
      if (tc.function?.name) entry.name += tc.function.name;
      if (tc.function?.arguments) entry.arguments += tc.function.arguments;
      const signature = readToolCallSignature(tc);
      if (signature) entry.thoughtSignature = signature;
    }
  }

  // On finish, flush this choice's accumulated tool calls as complete functionCall
  // parts, then drop them so a later chunk can never flush them again.
  const pending = state?.toolCallAccum?.[choiceIndex];
  if (choice.finish_reason && state?.toolCallAccum && pending) {
    for (const key of Object.keys(pending)) {
      const entry = pending[Number(key)];
      if (!entry.name) continue;
      parts.push(
        buildFunctionCallPart(entry.id, entry.name, entry.arguments, entry.thoughtSignature)
      );
    }
    delete state.toolCallAccum[choiceIndex];
  }

  // Skip pure role-only deltas with no content and no finish signal.
  if (parts.length === 0 && !choice.finish_reason) return null;

  const candidate: GeminiCandidate = {
    content: {
      role: "model",
      parts: parts.length > 0 ? parts : [{ text: "" }],
    },
    index: choiceIndex,
  };

  if (choice.finish_reason) {
    candidate.finishReason = OPENAI_TO_GEMINI_FINISH_REASON[choice.finish_reason] ?? "STOP";
  }
  return candidate;
}

/**
 * Build a Gemini-shape chunk from a single OpenAI delta event — one candidate per
 * choice (`candidateCount > 1` streams several choices).
 *
 * Returns `null` when the event has nothing to forward (only role-only or
 * buffered tool-call deltas with no finish_reason, or a usage-only chunk after
 * usage was already emitted) so the caller can skip it.
 *
 * Exported for unit testing the per-chunk mapping in isolation.
 */
export function openAIChunkToGeminiChunk(
  parsed: OpenAIStreamChunk,
  fallbackModel: string,
  state?: GeminiToolCallState,
  options: GeminiResponseOptions = {}
): GeminiStreamChunk | null {
  const choices = Array.isArray(parsed.choices) ? parsed.choices : [];

  if (choices.length === 0) {
    // Trailing usage-only chunk (`choices: []` + `usage`, stream_options.include_usage).
    if (!parsed.usage || state?.usageEmitted) return null;
    if (state) state.usageEmitted = true;
    return {
      usageMetadata: openAIUsageToGeminiUsageMetadata(parsed.usage),
      modelVersion: parsed.model || fallbackModel,
    };
  }

  const candidates: GeminiCandidate[] = [];
  let finished = false;
  choices.forEach((choice, arrayIdx) => {
    if (!choice) return;
    if (choice.finish_reason) finished = true;
    const choiceIndex = typeof choice.index === "number" ? choice.index : arrayIdx;
    const candidate = streamChoiceToCandidate(choice, choiceIndex, state, options);
    if (candidate) candidates.push(candidate);
  });

  // Role-only / buffered tool-call deltas: nothing to forward. Any partial usage
  // they carry is dropped so it never burns `usageEmitted` before the real total.
  if (candidates.length === 0) return null;

  const out: GeminiStreamChunk = { candidates };

  // Attach usage + modelVersion on a final chunk (when a finish_reason is set).
  if (finished && parsed.usage) {
    out.usageMetadata = openAIUsageToGeminiUsageMetadata(parsed.usage);
    out.modelVersion = parsed.model || fallbackModel;
    if (state) state.usageEmitted = true;
  }

  return out;
}

/**
 * Wrap an OpenAI-SSE upstream `Response` and return a new `Response` whose
 * body is the equivalent Gemini SSE stream.
 *
 * Non-OK / no-body responses are passed through unchanged so that callers
 * upstream of the route can surface the error to the client untouched.
 */
export function transformOpenAISSEToGeminiSSE(
  upstreamResponse: Response,
  model: string,
  options: GeminiResponseOptions = {}
): Response {
  if (!upstreamResponse.ok || !upstreamResponse.body) {
    return upstreamResponse;
  }

  const decoder = new TextDecoder();
  const encoder = new TextEncoder();

  // OpenAI SSE events are delimited by a blank line. A single `chunk` may
  // contain partial lines; carry the trailing fragment over to the next
  // chunk so we never JSON.parse a half-event.
  let buffer = "";

  // Per-stream tool-call accumulator (shared across transform + flush).
  const toolCallState: GeminiToolCallState = {};

  const transform = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      buffer += decoder.decode(chunk, { stream: true });
      const lines = buffer.split("\n");
      // Last entry may be a partial line — keep it for the next chunk.
      buffer = lines.pop() ?? "";

      for (const rawLine of lines) {
        // Strip a trailing CR from CRLF-terminated upstreams.
        const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
        if (!line.startsWith("data:")) continue;

        const data = line.slice(5).trim();
        // Drop empty lines and the OpenAI `[DONE]` sentinel — Gemini SSE
        // ends by stream close, no sentinel needed.
        if (!data || data === "[DONE]") continue;

        let parsed: OpenAIStreamChunk;
        try {
          parsed = JSON.parse(data) as OpenAIStreamChunk;
        } catch {
          continue;
        }

        const geminiChunk = openAIChunkToGeminiChunk(parsed, model, toolCallState, options);
        if (!geminiChunk) continue;

        controller.enqueue(encoder.encode("data: " + JSON.stringify(geminiChunk) + "\r\n\r\n"));
      }
    },
    flush(controller) {
      // Drain any final buffered line. Gemini SSE ends on stream close —
      // no `[DONE]` sentinel is emitted.
      const line = buffer.endsWith("\r") ? buffer.slice(0, -1) : buffer;
      buffer = "";
      if (!line.startsWith("data:")) return;
      const data = line.slice(5).trim();
      if (!data || data === "[DONE]") return;
      let parsed: OpenAIStreamChunk;
      try {
        parsed = JSON.parse(data) as OpenAIStreamChunk;
      } catch {
        return;
      }
      const geminiChunk = openAIChunkToGeminiChunk(parsed, model, toolCallState, options);
      if (!geminiChunk) return;
      controller.enqueue(encoder.encode("data: " + JSON.stringify(geminiChunk) + "\r\n\r\n"));
    },
  });

  return new Response(upstreamResponse.body.pipeThrough(transform), {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      "Access-Control-Allow-Origin": "*",
    },
  });
}

interface OpenAIToolCall {
  id?: string;
  type?: string;
  function?: { name?: string; arguments?: string };
  thought_signature?: string;
  thoughtSignature?: string;
}

interface OpenAIMessage extends OpenAIReasoningSignatureFields {
  content?: string | null;
  reasoning_content?: string | null;
  role?: string;
  tool_calls?: OpenAIToolCall[];
}

interface OpenAINonStreamChoice {
  index?: number;
  message?: OpenAIMessage;
  finish_reason?: string | null;
}

interface OpenAINonStreamResponse {
  candidates?: unknown;
  error?: unknown;
  choices?: OpenAINonStreamChoice[];
  usage?: OpenAIUsage | null;
  model?: string;
}

interface GeminiNonStreamCandidate {
  content: { role: "model"; parts: GeminiPart[] };
  finishReason: string;
  index: number;
}

interface GeminiNonStreamResponse {
  candidates: GeminiNonStreamCandidate[];
  modelVersion: string;
  usageMetadata?: GeminiUsageMetadata;
}

/** One OpenAI choice (with a message) → its Gemini candidate. */
function messageChoiceToCandidate(
  message: OpenAIMessage,
  finish_reason: string | null | undefined,
  index: number,
  options: GeminiResponseOptions
): GeminiNonStreamCandidate {
  const parts: GeminiPart[] = [];
  if (message.reasoning_content && options.includeThoughts !== false) {
    parts.push(buildThoughtPart(String(message.reasoning_content), message));
  }
  // Text content — only emit a text part when there is actual text, so a
  // pure tool-call response isn't padded with an empty-string part.
  const toolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
  if (message.content || toolCalls.length === 0) {
    parts.push({ text: String(message.content ?? "") });
  }
  // Tool calls → functionCall parts (arguments JSON string → object).
  for (const tc of toolCalls) {
    parts.push(
      buildFunctionCallPart(
        tc.id,
        tc.function?.name || "",
        tc.function?.arguments,
        readToolCallSignature(tc)
      )
    );
  }

  const finishReason = OPENAI_TO_GEMINI_FINISH_REASON[finish_reason ?? "stop"] ?? "STOP";
  return { content: { role: "model", parts }, finishReason, index };
}

/**
 * Convert an OpenAI Chat Completions JSON response into a Gemini
 * `GenerateContentResponse` JSON. Used by the non-streaming
 * `:generateContent` path.
 */
export async function convertOpenAIResponseToGemini(
  response: Response,
  model: string,
  options: GeminiResponseOptions = {}
): Promise<Response> {
  if (!response.ok) return response;

  let body: OpenAINonStreamResponse;
  try {
    body = (await response.json()) as OpenAINonStreamResponse;
  } catch (err) {
    // Body wasn't JSON. Surface a Gemini-shape error so the SDK doesn't
    // choke on an unexpected payload.
    return Response.json(
      { error: { message: sanitizeErrorMessage(err), code: response.status } },
      {
        status: response.status,
        headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" },
      }
    );
  }

  // Already Gemini-shape (some upstreams may pre-translate) — pass through.
  if (body.candidates) {
    return Response.json(body, {
      headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" },
    });
  }

  // Surface upstream error objects untouched.
  if (body.error) {
    return Response.json(body, {
      status: response.status,
      headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" },
    });
  }

  // Every choice becomes its own candidate (candidateCount > 1 is forwarded as `n`).
  const candidates: GeminiNonStreamCandidate[] = [];
  (Array.isArray(body.choices) ? body.choices : []).forEach((choice, idx) => {
    if (!choice?.message) return;
    const index = typeof choice.index === "number" ? choice.index : idx;
    candidates.push(messageChoiceToCandidate(choice.message, choice.finish_reason, index, options));
  });
  if (candidates.length === 0) {
    return Response.json(body, {
      headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" },
    });
  }

  const geminiResponse: GeminiNonStreamResponse = {
    candidates,
    modelVersion: body.model || model,
  };

  if (body.usage) {
    geminiResponse.usageMetadata = openAIUsageToGeminiUsageMetadata(body.usage);
  }

  return Response.json(geminiResponse, {
    headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" },
  });
}
