/**
 * The single outbound path of the network deciders (TypeSafe, native OpenAI/Gemini Decisions).
 *
 * - `safeOutboundFetch` with the provider outbound guard (SSRF policy + global proxy), no
 *   retries, redirects refused (`allowRedirect: false` blocks every 3xx; the transport seam
 *   also receives `redirect: "error"`, #14239);
 * - the response body is read up to 64 KB (`readBoundedJson`, #14239), so a hostile or broken
 *   decider cannot make the router buffer an unbounded answer;
 * - one timeout bounds the whole round trip, body included, and a caller abort cancels it;
 * - failures are status-only: an upstream body can echo the prompt or the key.
 */
import { DEFAULT_DECISION_TIMEOUT_MS, MAX_DECISION_TIMEOUT_MS } from "./config.ts";
import { DECISION_MODEL_REQUEST_HEADER, type DecisionFailureReason } from "./types.ts";

export const MAX_DECISION_RESPONSE_BYTES = 64 * 1024;

export interface DecisionTransportInit {
  method: "POST";
  headers: Record<string, string>;
  body: string;
  timeoutMs: number;
  signal: AbortSignal;
  redirect: "error";
}

/** The HTTP seam: production uses safeOutboundFetch, tests inject a fake. */
export type DecisionTransport = (url: string, init: DecisionTransportInit) => Promise<Response>;

export const defaultDecisionTransport: DecisionTransport = async (url, init) => {
  // Lazy so this module stays free of the proxy/TLS fetch stack until the first call.
  const [{ safeOutboundFetch }, { getProviderOutboundGuard }] = await Promise.all([
    import("@/shared/network/safeOutboundFetch"),
    import("@/shared/network/outboundUrlGuardPolicy"),
  ]);
  return safeOutboundFetch(url, {
    method: init.method,
    headers: init.headers,
    body: init.body,
    signal: init.signal,
    timeoutMs: init.timeoutMs,
    redirect: init.redirect,
    allowRedirect: false,
    retry: false,
    guard: getProviderOutboundGuard(),
  });
};

class DecisionTransportError extends Error {
  constructor(readonly reason: DecisionFailureReason) {
    super(reason);
    this.name = "DecisionTransportError";
  }
}

/**
 * Parse a JSON body of at most `maxBytes`; throws `oversized` / `invalid_json`. Takes a
 * Request too: the native `/v1/decisions` route (#18838) reads its inbound body with it.
 */
export async function readBoundedJson(
  response: Pick<Response, "body">,
  maxBytes = MAX_DECISION_RESPONSE_BYTES
): Promise<unknown> {
  return (await readBoundedJsonWithSize(response, maxBytes)).body;
}

async function readBoundedBytes(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number
): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const result = await reader.read();
      if (result.done) break;
      size += result.value.byteLength;
      if (size > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error("oversized");
      }
      chunks.push(result.value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

/** Ceilings on the raw JSON structure, checked on the bytes before `JSON.parse` (#39). */
export interface JsonStructureLimits {
  /** Nesting depth of `{` / `[`. */
  maxDepth: number;
  /** `{` + `[` outside strings. */
  maxContainers: number;
  /** `:` + `,` outside strings: object members and array elements. */
  maxMembers: number;
  /** Body bytes outside long strings (media payloads); `longStringBytes` sets "long". */
  maxStructuralBytes: number;
  /** Only string values qualify: a property name is never a long (exempt) string. */
  longStringBytes: number;
  /** Raw bytes of one property name; a longer name rejects the body. */
  maxKeyBytes: number;
}

/**
 * Decision bodies are at most ~6 levels deep; the counts admit the widest Gemini spec of
 * 1000 questions × 100 instruction blocks (~103k containers, ~405k members) or × 255 choice
 * criteria. Base64 media rides in long strings; property names stay short.
 */
export const DECISION_JSON_STRUCTURE_LIMITS: JsonStructureLimits = {
  maxDepth: 24,
  maxContainers: 125_000,
  maxMembers: 600_000,
  maxStructuralBytes: 16 * 1024 * 1024,
  longStringBytes: 1024,
  maxKeyBytes: 1024,
};

const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const COLON = 0x3a;

/** Index of the quote closing a string whose content starts at `start`; -1 when unterminated. */
function closingQuoteIndex(bytes: Uint8Array, start: number): number {
  for (let from = start; ;) {
    const quote = bytes.indexOf(QUOTE, from);
    if (quote < 0) return -1;
    // The backslash run before each quote is scanned once: the whole scan stays O(n).
    let backslashes = 0;
    while (quote - backslashes - 1 >= start && bytes[quote - backslashes - 1] === BACKSLASH) {
      backslashes++;
    }
    if (backslashes % 2 === 0) return quote;
    from = quote + 1;
  }
}

function isJsonWhitespace(byte: number): boolean {
  return byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d;
}

/** True when the string closed at `end` is a property name: the next non-space byte is `:`. */
function isPropertyName(bytes: Uint8Array, end: number): boolean {
  let next = end + 1;
  while (next < bytes.length && isJsonWhitespace(bytes[next])) next++;
  return bytes[next] === COLON;
}

/**
 * Bytes of the string `bytes[start..end]` exempt from `maxStructuralBytes`: a long value
 * (media) is, a property name never is. -1 when the name itself is over `maxKeyBytes`.
 */
function exemptStringBytes(
  bytes: Uint8Array,
  start: number,
  end: number,
  limits: JsonStructureLimits
): number {
  const length = end - start - 1;
  if (isPropertyName(bytes, end)) return length > limits.maxKeyBytes ? -1 : 0;
  return length > limits.longStringBytes ? end - start + 1 : 0;
}

type StructureCounts = { depth: number; containers: number; members: number };

/** Counts one byte outside a string; true once a count passes its limit. */
function countStructureByte(
  byte: number,
  counts: StructureCounts,
  limits: JsonStructureLimits
): boolean {
  if (byte === 0x7b || byte === 0x5b) {
    counts.depth++;
    counts.containers++;
    return counts.depth > limits.maxDepth || counts.containers > limits.maxContainers;
  }
  if (byte === 0x7d || byte === 0x5d) counts.depth--;
  else if (byte === 0x3a || byte === 0x2c) return ++counts.members > limits.maxMembers;
  return false;
}

/**
 * One O(n) pass over raw JSON bytes, no allocation: true when the body would exceed a
 * structure limit once parsed. Malformed input is left to `JSON.parse` to reject.
 */
export function exceedsJsonStructureLimits(
  bytes: Uint8Array,
  limits: JsonStructureLimits = DECISION_JSON_STRUCTURE_LIMITS
): boolean {
  const counts: StructureCounts = { depth: 0, containers: 0, members: 0 };
  let longStringTotal = 0;
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] !== QUOTE) {
      if (countStructureByte(bytes[i], counts, limits)) return true;
      continue;
    }
    const end = closingQuoteIndex(bytes, i + 1);
    if (end < 0) return false;
    const exempt = exemptStringBytes(bytes, i, end, limits);
    // `i - longStringTotal`: the structural bytes before this string.
    if (exempt < 0 || i - longStringTotal > limits.maxStructuralBytes) return true;
    longStringTotal += exempt;
    i = end;
  }
  return bytes.length - longStringTotal > limits.maxStructuralBytes;
}

/**
 * Bounded parse with byte count for routes serving different native request limits. With
 * `structure`, raw bytes over those limits throw `structural_limit` before `JSON.parse`.
 */
export async function readBoundedJsonWithSize(
  response: Pick<Response, "body">,
  maxBytes = MAX_DECISION_RESPONSE_BYTES,
  structure?: JsonStructureLimits
): Promise<{ body: unknown; bytes: number }> {
  if (!response.body) throw new Error("invalid_json");
  const bytes = await readBoundedBytes(response.body, maxBytes);
  if (structure && exceedsJsonStructureLimits(bytes, structure)) {
    throw new Error("structural_limit");
  }
  try {
    return { body: JSON.parse(new TextDecoder().decode(bytes)), bytes: bytes.byteLength };
  } catch {
    throw new Error("invalid_json");
  }
}

export type DecisionPostFailure = {
  ok: false;
  reason: DecisionFailureReason;
  status?: number;
  latencyMs: number;
};

export type DecisionPostResult =
  { ok: true; data: unknown; latencyMs: number } | DecisionPostFailure;

export interface DecisionPostOptions {
  url: string;
  headers: Record<string, string>;
  body: unknown;
  timeoutMs: number;
  signal?: AbortSignal | null;
  transport?: DecisionTransport;
  now?: () => number;
}

/** Map a thrown transport error to a reason; the message itself is never kept. */
function reasonFor(error: unknown, controller: AbortController): DecisionFailureReason {
  if (error instanceof DecisionTransportError) return error.reason;
  if (controller.signal.aborted) return "timeout";
  const record = error as { name?: unknown; code?: unknown } | null;
  if (record?.name === "AbortError" || record?.code === "TIMEOUT") return "timeout";
  return "network_error";
}

async function cancelBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // The status is all the caller needs; a body that cannot be cancelled is dropped.
  }
}

async function sendDecision(
  options: DecisionPostOptions,
  timeoutMs: number,
  controller: AbortController
): Promise<unknown> {
  const transport = options.transport ?? defaultDecisionTransport;
  const response = await transport(options.url, {
    method: "POST",
    headers: {
      ...options.headers,
      "Content-Type": "application/json",
      [DECISION_MODEL_REQUEST_HEADER]: "1",
    },
    body: JSON.stringify(options.body),
    timeoutMs,
    signal: controller.signal,
    redirect: "error",
  });
  if (!response.ok) {
    await cancelBody(response);
    throw Object.assign(new DecisionTransportError("http_error"), { status: response.status });
  }
  try {
    return await readBoundedJson(response);
  } catch {
    throw new DecisionTransportError(controller.signal.aborted ? "timeout" : "invalid_response");
  }
}

/** One decision round trip. Never throws. */
export async function postDecisionJson(options: DecisionPostOptions): Promise<DecisionPostResult> {
  const now = options.now ?? Date.now;
  const startedAt = now();
  const elapsed = () => Math.max(0, now() - startedAt);
  if (options.signal?.aborted) return { ok: false, reason: "timeout", latencyMs: 0 };

  const controller = new AbortController();
  let rejectStop: (error: DecisionTransportError) => void = () => {};
  const stopped = new Promise<never>((_, reject) => {
    rejectStop = reject;
  });
  // The race below observes the rejection; this keeps a late one from surfacing as unhandled.
  stopped.catch(() => {});
  const stop = (reason: DecisionFailureReason) => {
    controller.abort();
    rejectStop(new DecisionTransportError(reason));
  };
  const onCallerAbort = () => stop("timeout");
  options.signal?.addEventListener("abort", onCallerAbort, { once: true });
  // Callers pass a clamped value already; the explicit bound here keeps the timer delay
  // provably capped at the call site, whatever a future caller passes.
  const timeoutMs =
    options.timeoutMs > 0 && options.timeoutMs <= MAX_DECISION_TIMEOUT_MS
      ? options.timeoutMs
      : DEFAULT_DECISION_TIMEOUT_MS;
  const timer = setTimeout(() => stop("timeout"), timeoutMs);

  try {
    const data = await Promise.race([sendDecision(options, timeoutMs, controller), stopped]);
    return { ok: true, data, latencyMs: elapsed() };
  } catch (error) {
    const status = (error as { status?: unknown }).status;
    return {
      ok: false,
      reason: reasonFor(error, controller),
      ...(typeof status === "number" ? { status } : {}),
      latencyMs: elapsed(),
    };
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onCallerAbort);
  }
}
