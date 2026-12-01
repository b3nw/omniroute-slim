// Pure SSE-payload -> collected-stream parsing for the Antigravity executor,
// plus the SSE -> synthetic JSON collector (collectAntigravityStreamToResponse).
// Extracted from antigravity.ts (no host state, no fetch/auth).
import { randomUUID } from "crypto";
import { normalizeOpenAICompatibleFinishReasonString } from "../../utils/finishReason.ts";
import { buildErrorBody } from "../../utils/error.ts";
import { disarmComboTargetTimeout } from "../../services/combo/comboAbortReasons.ts";
import {
  attachPendingThoughtSignature,
  geminiUsageMetadataToOpenAIUsage,
  readPartThoughtSignature,
} from "../../utils/geminiResponseParts.ts";
import type { ExecutorLog } from "../base.ts";

export type AntigravityCollectedStream = {
  textContent: string;
  finishReason: string;
  toolCalls: Array<{
    id: string;
    index: number;
    type: "function";
    function: { name: string; arguments: string };
    thought_signature?: string;
  }>;
  usage: Record<string, unknown> | null;
  remainingCredits: Array<{ creditType: string; creditAmount: string }> | null;
  /** `thought: true` part text, surfaced as reasoning_content (never visible content). */
  reasoningContent?: string;
  /** Last thoughtSignature seen, attached to (and cached for) the next functionCall. */
  pendingThoughtSignature?: string | null;
  /** Connection namespace for the signature cache key (matches the request side). */
  signatureNamespace?: string | null;
};

export function stripZeroWidth(value: unknown): unknown {
  if (typeof value === "string") {
    return value.replace(/[\u200B-\u200D\uFEFF]/g, "");
  }
  if (Array.isArray(value)) {
    return value.map((item) => stripZeroWidth(item));
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, item]) => [
        key,
        stripZeroWidth(item),
      ])
    );
  }
  return value;
}

export function parseAntigravityTextualToolCall(
  text: unknown
): { name: string; args: unknown } | null {
  if (typeof text !== "string") return null;
  const normalized = text.replace(/[\u200B-\u200D\uFEFF]/g, "");
  const match = normalized.match(
    /^[\s\S]*?\[Tool call:\s*([^\]\n]+)\]\s*\nArguments:\s*([\s\S]+?)\s*$/
  );
  if (!match) return null;
  const name = match[1]?.trim();
  const rawArgs = match[2]?.trim();
  if (!name || !rawArgs) return null;
  try {
    return { name, args: stripZeroWidth(JSON.parse(rawArgs)) };
  } catch {
    return null;
  }
}

export function addAntigravityTextualToolCall(
  collected: AntigravityCollectedStream,
  parsed: { name: string; args: unknown }
): void {
  collected.toolCalls.push({
    id: `${parsed.name}-${Date.now()}-${collected.toolCalls.length}`,
    index: collected.toolCalls.length,
    type: "function",
    function: {
      name: parsed.name,
      arguments: JSON.stringify(parsed.args || {}),
    },
  });
  collected.finishReason = "tool_calls";
}

export function processAntigravitySSEPayload(
  payload: string,
  collected: AntigravityCollectedStream,
  log?: { debug?: (scope: string, message: string) => void }
) {
  if (!payload || payload === "[DONE]") return;
  try {
    const parsed = JSON.parse(payload);
    const markdown =
      typeof parsed?.markdown === "string"
        ? parsed.markdown
        : typeof parsed?.response?.markdown === "string"
          ? parsed.response.markdown
          : null;
    if (markdown) {
      collected.textContent += markdown;
    }
    const candidate = parsed?.response?.candidates?.[0];
    if (candidate?.content?.parts) {
      for (const part of candidate.content.parts) {
        const signature = readPartThoughtSignature(part);
        if (signature) collected.pendingThoughtSignature = signature;
        // Native function calls: Gemini 3.x responds to functionDeclarations with a
        // native functionCall part (usually carrying a thoughtSignature), NOT the
        // legacy "[Tool call: ...]" textual format. Dropping these left the collected
        // stream empty on every tools request → synthetic 502 "Provider returned
        // empty content" (Chatwit Captain Copilot / reply suggestion outage, #7037).
        if (part.functionCall && typeof part.functionCall.name === "string") {
          const fc = part.functionCall;
          const toolCall: AntigravityCollectedStream["toolCalls"][number] = {
            id:
              typeof fc.id === "string" && fc.id.length > 0
                ? fc.id
                : `${fc.name}-${Date.now()}-${collected.toolCalls.length}`,
            index: collected.toolCalls.length,
            type: "function",
            function: {
              name: fc.name,
              arguments: JSON.stringify(stripZeroWidth(fc.args ?? {})),
            },
          };
          attachPendingThoughtSignature(collected, toolCall);
          collected.toolCalls.push(toolCall);
          collected.finishReason = "tool_calls";
          continue;
        }
        if (typeof part.text !== "string") continue;
        // Thinking-model thought parts are reasoning, never visible content.
        if (part.thought === true) {
          collected.reasoningContent = (collected.reasoningContent ?? "") + part.text;
          continue;
        }
        // A visible text part can carry the turn's thoughtSignature (Gemini puts it
        // on the first part); the text itself is still the answer.
        const textualToolCall = parseAntigravityTextualToolCall(part.text);
        if (textualToolCall) {
          addAntigravityTextualToolCall(collected, textualToolCall);
        } else {
          collected.textContent += part.text;
        }
      }
    }
    // Preserve a tool-call finish reason: once a native `part.functionCall`
    // (or textual tool call) has populated `toolCalls`, the candidate's own
    // finish reason (often STOP) must not clobber it (#7037 — a tool-only
    // response would otherwise report STOP and lose its tool-call signal).
    if (candidate?.finishReason && collected.toolCalls.length === 0) {
      collected.finishReason = normalizeOpenAICompatibleFinishReasonString(
        String(candidate.finishReason).toLowerCase()
      );
    }
    if (parsed?.response?.usageMetadata) {
      collected.usage = geminiUsageMetadataToOpenAIUsage(parsed.response.usageMetadata);
    }
    if (Array.isArray(parsed?.remainingCredits)) {
      collected.remainingCredits = parsed.remainingCredits;
    }
  } catch {
    log?.debug?.("SSE_PARSE", `Skipping malformed SSE line: ${payload.slice(0, 80)}`);
  }
}

export function processAntigravitySSEText(
  text: string,
  partialLine: { value: string },
  collected: AntigravityCollectedStream,
  log?: { debug?: (scope: string, message: string) => void }
) {
  partialLine.value += text;
  const lines = partialLine.value.split("\n");
  partialLine.value = lines.pop() || "";

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("data:")) continue;
    processAntigravitySSEPayload(trimmed.slice(5).trim(), collected, log);
  }
}

export function flushAntigravitySSEText(
  partialLine: { value: string },
  collected: AntigravityCollectedStream,
  log?: { debug?: (scope: string, message: string) => void }
) {
  const trimmed = partialLine.value.trim();
  partialLine.value = "";
  if (!trimmed.startsWith("data:")) return;
  processAntigravitySSEPayload(trimmed.slice(5).trim(), collected, log);
}

export type AntigravityCollectResult = {
  response: Response;
  url: string;
  headers: Record<string, string>;
  transformedBody: Record<string, unknown>;
};

const SSE_TIMEOUT_MESSAGE = "SSE collection timed out";
const SSE_ABORT_MESSAGE = "Request aborted during SSE collection";
// Matches the start of an SSE `data:` field line (not "data:" inside a payload).
const SSE_DATA_LINE_START = /(?:^|\n)\s*data:/;

/**
 * Race one `reader.read()` against the collection deadline AND the request signal.
 * Listeners are `{ once: true }` and removed as soon as the race settles, so a long
 * stream never accumulates abort listeners (one per chunk) on either signal.
 */
function readWithDeadline<T>(
  read: Promise<T>,
  timeout: AbortSignal,
  signal?: AbortSignal | null
): Promise<T> {
  if (timeout.aborted) return Promise.reject(new Error(SSE_TIMEOUT_MESSAGE));
  if (signal?.aborted) return Promise.reject(new Error(SSE_ABORT_MESSAGE));
  let cleanup = () => {};
  const interrupted = new Promise<never>((_, reject) => {
    const onTimeout = () => reject(new Error(SSE_TIMEOUT_MESSAGE));
    const onAbort = () => reject(new Error(SSE_ABORT_MESSAGE));
    timeout.addEventListener("abort", onTimeout, { once: true });
    signal?.addEventListener("abort", onAbort, { once: true });
    cleanup = () => {
      timeout.removeEventListener("abort", onTimeout);
      signal?.removeEventListener("abort", onAbort);
    };
  });
  return Promise.race([read, interrupted]).finally(cleanup);
}

function syntheticJsonResponse(body: unknown, status: number, statusText?: string): Response {
  return new Response(JSON.stringify(body), {
    status,
    ...(statusText ? { statusText } : {}),
    headers: [["Content-Type", "application/json"]],
  });
}

/**
 * Collect an Antigravity SSE response into a single non-streaming chat.completion.
 *
 * Never throws: a clean end returns the upstream status, the collection deadline
 * returns 504 (partial content, finish_reason "length"), a request abort returns 499
 * and an unexpected mid-stream read error returns 502 — never a partial 200. On any
 * interruption the reader is released and the body cancelled exactly once so the
 * socket goes back to the Undici pool (#4309). The first SSE `data:` event disarms
 * the combo per-target startup timeout so `nonStreamingTargetTimeoutMs` takes over.
 */
export async function collectAntigravityStreamToResponse(params: {
  response: Response;
  model: string;
  url: string;
  headers: Record<string, string>;
  transformedBody: Record<string, unknown>;
  log?: ExecutorLog | null;
  signal?: AbortSignal | null;
  timeoutMs: number;
  signatureNamespace?: string | null;
}): Promise<AntigravityCollectResult> {
  const { response, model, url, headers, transformedBody, log, signal, timeoutMs } = params;
  if (!response.body) return { response, url, headers, transformedBody };

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const logger = log || undefined;
  const collected: AntigravityCollectedStream = {
    textContent: "",
    finishReason: "stop",
    toolCalls: [],
    usage: null,
    remainingCredits: null,
    signatureNamespace: params.signatureNamespace ?? null,
  };
  const partialLine = { value: "" };
  // Explicit ref'd timer (not AbortSignal.timeout, which is unref'd in Node) so a
  // hung stream still fires the deadline, and the timer is cleared on completion.
  const timeoutController = new AbortController();
  const timeoutId = setTimeout(() => timeoutController.abort(), timeoutMs);
  let outcome: "done" | "timeout" | "aborted" | "error" = "done";
  let firstEventSeen = false;
  try {
    while (true) {
      if (signal?.aborted) throw new Error(SSE_ABORT_MESSAGE);
      const { done, value } = await readWithDeadline(
        reader.read(),
        timeoutController.signal,
        signal
      );
      if (done) break;
      const text = decoder.decode(value, { stream: true });
      if (!firstEventSeen && SSE_DATA_LINE_START.test(partialLine.value + text)) {
        firstEventSeen = true;
        disarmComboTargetTimeout(signal);
      }
      processAntigravitySSEText(text, partialLine, collected, logger);
    }
  } catch (err) {
    const msg = (err as Error)?.message || String(err);
    outcome =
      timeoutController.signal.aborted || msg === SSE_TIMEOUT_MESSAGE
        ? "timeout"
        : signal?.aborted || msg === SSE_ABORT_MESSAGE
          ? "aborted"
          : "error";
    log?.warn?.("SSE_COLLECT", `Error collecting SSE stream: ${msg}`);
  } finally {
    clearTimeout(timeoutId);
    try {
      reader.releaseLock();
    } catch (_) {}
  }
  if (outcome !== "done") {
    // Cancel the stream to prevent locking the socket in Undici pool
    try {
      response.body?.cancel().catch(() => {});
    } catch (_) {}
  }

  if (outcome === "aborted") {
    const synthetic = syntheticJsonResponse(buildErrorBody(499, "Request aborted"), 499);
    return { response: synthetic, url, headers, transformedBody };
  }
  if (outcome === "error") {
    const errBody = buildErrorBody(502, "Upstream SSE stream terminated unexpectedly");
    return { response: syntheticJsonResponse(errBody, 502), url, headers, transformedBody };
  }

  processAntigravitySSEText(decoder.decode(), partialLine, collected, logger);
  flushAntigravitySSEText(partialLine, collected, logger);

  const timedOut = outcome === "timeout";
  const reasoning = collected.reasoningContent
    ? { reasoning_content: collected.reasoningContent }
    : {};
  const result = {
    id: `chatcmpl-${Date.now()}-${randomUUID().slice(0, 8)}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [
      {
        index: 0,
        message:
          collected.toolCalls.length > 0
            ? {
                role: "assistant",
                content: collected.textContent || null,
                ...reasoning,
                tool_calls: collected.toolCalls,
              }
            : { role: "assistant", content: collected.textContent, ...reasoning },
        finish_reason: timedOut
          ? "length"
          : collected.toolCalls.length > 0
            ? "tool_calls"
            : collected.finishReason,
      },
    ],
    ...(collected.usage && { usage: collected.usage }),
    // Expose credit balance for upstream consumers (usage service, dashboard)
    ...(collected.remainingCredits && { _remainingCredits: collected.remainingCredits }),
  };

  const synthetic = timedOut
    ? syntheticJsonResponse(result, 504, "Gateway Timeout")
    : syntheticJsonResponse(result, response.status ?? 200, response.statusText);
  return { response: synthetic, url, headers, transformedBody };
}
