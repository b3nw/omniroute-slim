// OpenAI Chat Completions buffered-SSE -> chat.completion conversion.
// Extracted from sseParser.ts (file-size cap): pure parsing, no host state, following
// the handlers submodule pattern (geminiResponse.ts). Every choice is accumulated by
// its own `index`, so `n > 1` streams (e.g. /v1beta `candidateCount` forwarded as `n`)
// keep interleaved and multi-choice-per-event deltas apart.
import { appendToolCallArgumentDelta } from "../../utils/toolCallArguments.ts";

type JsonRecord = Record<string, unknown>;

type AccumulatedToolCall = {
  id: string | null;
  index: number;
  type: string;
  function: { name: string; arguments: string };
};

type OpenAIChoiceAccumulator = {
  index: number;
  role: string;
  contentParts: string[];
  refusalParts: string[];
  reasoningParts: string[];
  accumulatedToolCalls: Map<string, AccumulatedToolCall>;
  unknownToolCallSeq: number;
  finishReason: string;
};

function asRecord(value: unknown): JsonRecord | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonRecord) : null;
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

/** Valid JSON `data:` payloads (malformed lines and `[DONE]` skipped). */
function readOpenAIChunks(rawSSE: unknown): { chunks: JsonRecord[]; sawChoices: boolean } {
  const chunks: JsonRecord[] = [];
  let sawChoices = false;
  for (const line of String(rawSSE || "").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("data:")) continue;
    const payload = trimmed.slice(5).trim();
    if (!payload || payload === "[DONE]") continue;
    try {
      const parsed: unknown = JSON.parse(payload);
      const record = asRecord(parsed);
      if (Array.isArray(record?.choices)) sawChoices = true;
      if (record) chunks.push(record);
    } catch {
      // Ignore malformed SSE lines and continue best-effort parsing.
    }
  }
  return { chunks, sawChoices };
}

function newChoiceAccumulator(index: number): OpenAIChoiceAccumulator {
  return {
    index,
    role: "assistant",
    contentParts: [],
    refusalParts: [],
    reasoningParts: [],
    accumulatedToolCalls: new Map(),
    unknownToolCallSeq: 0,
    finishReason: "stop",
  };
}

function getToolCallKey(acc: OpenAIChoiceAccumulator, toolCall: JsonRecord): string {
  if (Number.isInteger(toolCall.index)) return `idx:${toolCall.index}`;
  if (toolCall.id != null) return `id:${String(toolCall.id)}`;
  acc.unknownToolCallSeq += 1;
  return `seq:${acc.unknownToolCallSeq}`;
}

// T18: Accumulate tool calls correctly across streamed chunks (per choice).
function accumulateToolCall(acc: OpenAIChoiceAccumulator, toolCall: JsonRecord): void {
  const fn = asRecord(toolCall.function);
  const key = getToolCallKey(acc, toolCall);
  const existing = acc.accumulatedToolCalls.get(key);
  const deltaArgs = typeof fn?.arguments === "string" ? fn.arguments : "";
  const id = toolCall.id != null ? String(toolCall.id) : null;

  if (!existing) {
    acc.accumulatedToolCalls.set(key, {
      id,
      index: Number.isInteger(toolCall.index)
        ? (toolCall.index as number)
        : acc.accumulatedToolCalls.size,
      type: nonEmptyString(toolCall.type) ?? "function",
      function: { name: nonEmptyString(fn?.name) ?? "unknown", arguments: deltaArgs },
    });
    return;
  }
  existing.id = existing.id || id;
  if (!Number.isInteger(existing.index) && Number.isInteger(toolCall.index)) {
    existing.index = toolCall.index as number;
  }
  const name = nonEmptyString(fn?.name);
  if (name && !existing.function.name) existing.function.name = name;
  existing.function.arguments = appendToolCallArgumentDelta(existing.function.arguments, deltaArgs);
}

function accumulateChoiceDelta(acc: OpenAIChoiceAccumulator, choice: JsonRecord): void {
  const delta = asRecord(choice.delta) ?? {};
  const role = nonEmptyString(delta.role);
  if (role) acc.role = role;
  const content = nonEmptyString(delta.content);
  if (content) acc.contentParts.push(content);
  const refusal = nonEmptyString(delta.refusal);
  if (refusal) acc.refusalParts.push(refusal);
  const reasoningContent = nonEmptyString(delta.reasoning_content);
  if (reasoningContent) acc.reasoningParts.push(reasoningContent);
  // Normalize `reasoning` alias (NVIDIA kimi-k2.5 etc.)
  const reasoning = nonEmptyString(delta.reasoning);
  if (reasoning && !delta.reasoning_content) acc.reasoningParts.push(reasoning);

  if (Array.isArray(delta.tool_calls)) {
    for (const toolCall of delta.tool_calls) {
      const record = asRecord(toolCall);
      if (record) accumulateToolCall(acc, record);
    }
  }
  const finishReason = nonEmptyString(choice.finish_reason);
  if (finishReason) acc.finishReason = finishReason;
}

function materializeChoice(acc: OpenAIChoiceAccumulator): JsonRecord {
  const message: JsonRecord = {
    role: acc.role,
    content: acc.contentParts.length > 0 ? acc.contentParts.join("").trim() : "",
  };
  if (acc.refusalParts.length > 0) message.refusal = acc.refusalParts.join("");
  const reasoning = acc.reasoningParts.length > 0 ? acc.reasoningParts.join("").trim() : "";
  if (reasoning) message.reasoning_content = reasoning;

  let finishReason = acc.finishReason;
  const finalToolCalls = [...acc.accumulatedToolCalls.values()].sort((a, b) => {
    const ai = Number.isInteger(a.index) ? a.index : 0;
    const bi = Number.isInteger(b.index) ? b.index : 0;
    return ai - bi;
  });
  if (finalToolCalls.length > 0) {
    finishReason = "tool_calls"; // T18 normalization (this choice only)
    message.tool_calls = finalToolCalls;
  }
  return { index: acc.index, message, finish_reason: finishReason };
}

/** The first chunk's `key` when set, else the first later chunk that carries it. */
function chunkMetadata(
  chunks: JsonRecord[],
  key: string,
  isSet: (value: unknown) => boolean
): unknown {
  return chunks.find((chunk) => isSet(chunk[key]))?.[key];
}

/**
 * Convert OpenAI-style SSE chunks into a single non-streaming JSON response.
 * Used as a fallback when upstream returns text/event-stream for stream=false.
 */
export function parseSSEToOpenAIResponse(
  rawSSE: unknown,
  fallbackModel?: string | null
): JsonRecord | null {
  const { chunks, sawChoices } = readOpenAIChunks(rawSSE);
  if (chunks.length === 0 || !sawChoices) return null;

  const accumulators = new Map<number, OpenAIChoiceAccumulator>();
  let usage: JsonRecord | null = null;

  for (const chunk of chunks) {
    if (Array.isArray(chunk.choices)) {
      chunk.choices.forEach((value: unknown, arrayIdx: number) => {
        const choice = asRecord(value);
        if (!choice) return;
        const rawIndex = choice.index;
        const index =
          typeof rawIndex === "number" && Number.isInteger(rawIndex) && rawIndex >= 0
            ? rawIndex
            : arrayIdx;
        let acc = accumulators.get(index);
        if (!acc) {
          acc = newChoiceAccumulator(index);
          accumulators.set(index, acc);
        }
        accumulateChoiceDelta(acc, choice);
      });
    }
    const chunkUsage = asRecord(chunk.usage);
    if (chunkUsage) usage = chunkUsage;
  }

  const choices =
    accumulators.size > 0
      ? [...accumulators.values()].sort((a, b) => a.index - b.index).map(materializeChoice)
      : [materializeChoice(newChoiceAccumulator(0))];

  const id = chunkMetadata(chunks, "id", (value) => value != null);
  const created = chunkMetadata(chunks, "created", Boolean);
  const model = chunkMetadata(chunks, "model", Boolean);
  const result: JsonRecord = {
    id: id != null ? String(id) : `chatcmpl-${Date.now()}`,
    object: "chat.completion",
    created: created || Math.floor(Date.now() / 1000),
    model: model || fallbackModel || "unknown",
    choices,
  };
  if (usage) result.usage = usage;
  return result;
}
