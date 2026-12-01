// OpenAI helper functions for translator
import {
  applyGeminiV1betaHintsForNonGemini,
  deleteGeminiV1betaHints,
} from "./geminiV1betaHints.ts";
import { MISTRAL_VIBE_CALL_TYPES } from "../../config/mistralVibeClient.ts";
import { normalizeBaseMimeType, parseBase64DataUri } from "./dataUri.ts";
import {
  describeUnsupportedBlockFallback,
  formatFileUrlFallback,
  isDataUri,
  readFileUrlBlock,
  stripInternalContentBlockMetadata,
} from "./internalContentMetadata.ts";

// Content block types OpenAI Chat Completions accepts on `user` turns (`input_audio` per
// upstream decolua/9router#913). Assistant turns accept only `text` / `refusal`, and
// system / developer / tool turns only `text`; `filterToOpenAIFormat()` converts every
// other block (AI-SDK `image`, `document`, `audio_url`, internal `file_url`, ...) to one
// of these or to readable text.
export const VALID_OPENAI_CONTENT_TYPES = ["text", "image_url", "file", "input_audio"];
export const VALID_OPENAI_MESSAGE_TYPES = [
  "text",
  "image_url",
  "file",
  "input_audio",
  "refusal",
  "tool_calls",
  "tool_result",
];
const CLAUDE_TOOL_CHOICE_REQUIRED = "an" + "y";

// Gemini thought-signature replay metadata (recorded by the /v1beta ingress for
// Gemini-family egress). Strict OpenAI-compatible upstreams reject these keys with 400.
const GEMINI_SIGNATURE_KEYS = [
  "thoughtSignature",
  "thought_signature",
  "reasoning_signature",
  "thinking_signature",
];

function stripGeminiSignatureKeys<T>(value: T): T {
  if (!value || typeof value !== "object") return value;
  const record = value as Record<string, unknown>;
  if (!GEMINI_SIGNATURE_KEYS.some((key) => key in record)) return value;
  const { thoughtSignature, thought_signature, reasoning_signature, thinking_signature, ...rest } =
    record;
  return rest as T;
}

// Keys that carry real reasoning payload; an item with none of them is an empty shell.
const REASONING_DETAIL_PAYLOAD_KEYS = [
  "data",
  "encrypted_content",
  "text",
  "content",
  "summary",
  "summary_text",
];
const REASONING_DETAIL_SHELL_KEYS = new Set(["type", "id", "index", "format"]);

const hasPayloadValue = (value: unknown): boolean =>
  value !== undefined &&
  value !== null &&
  value !== "" &&
  !(Array.isArray(value) && value.length === 0);

// Gemini replays its thoughtSignature as `{ type: "reasoning.encrypted", signature }`
// (responseTranslator / gemini-to-openai). Drop those signatures (and the empty shells they
// leave) from `reasoning_details`; returns `undefined` when nothing (or a malformed
// non-array) remains, and the same reference when nothing changed. Non-mutating.
function stripGeminiSignaturesFromReasoningDetails(details: unknown): unknown[] | undefined {
  if (!Array.isArray(details)) return undefined;
  const cleaned = details.flatMap((item) => {
    if (!isContentBlock(item)) return [item];
    const signed = "signature" in item || GEMINI_SIGNATURE_KEYS.some((key) => key in item);
    if (!signed && !Object.keys(item).every((key) => REASONING_DETAIL_SHELL_KEYS.has(key))) {
      return [item];
    }
    const { signature, ...rest } = stripGeminiSignatureKeys(item);
    return REASONING_DETAIL_PAYLOAD_KEYS.some((key) => hasPayloadValue(rest[key])) ? [rest] : [];
  });
  if (cleaned.length === 0) return undefined;
  const unchanged =
    cleaned.length === details.length && cleaned.every((item, i) => item === details[i]);
  return unchanged ? details : cleaned;
}

function stripGeminiReplayMetadata(msg) {
  let clean = stripGeminiSignatureKeys(msg);
  if (isContentBlock(clean) && "reasoning_details" in clean) {
    const details = stripGeminiSignaturesFromReasoningDetails(clean.reasoning_details);
    if (details === undefined) {
      const { reasoning_details, ...withoutDetails } = clean;
      clean = withoutDetails;
    } else if (details !== clean.reasoning_details) {
      clean = { ...clean, reasoning_details: details };
    }
  }
  if (!Array.isArray(clean?.tool_calls)) return clean;
  const toolCalls = clean.tool_calls.map((tc) => {
    const cleanCall = stripGeminiSignatureKeys(tc);
    const fn = stripGeminiSignatureKeys(cleanCall?.function);
    return fn === cleanCall?.function ? cleanCall : { ...cleanCall, function: fn };
  });
  return toolCalls.every((tc, i) => tc === clean.tool_calls[i])
    ? clean
    : { ...clean, tool_calls: toolCalls };
}

type ContentBlock = Record<string, unknown>;

const isContentBlock = (value: unknown): value is ContentBlock =>
  !!value && typeof value === "object" && !Array.isArray(value);

const nonEmptyString = (value: unknown): string | undefined =>
  typeof value === "string" && value ? value : undefined;

const HTTP_URL_RE = /^https?:\/\//i;
const emptyTextBlock = (): ContentBlock => ({ type: "text", text: "" });

// Base MIME → OpenAI `input_audio.format` (Chat Completions only accepts wav / mp3).
const INPUT_AUDIO_FORMATS = new Map([
  ["audio/wav", "wav"],
  ["audio/x-wav", "wav"],
  ["audio/wave", "wav"],
  ["audio/mpeg", "mp3"],
  ["audio/mp3", "mp3"],
]);

// `file` keys OpenAI Chat Completions accepts; any other key forces a clean rebuild.
const OPENAI_FILE_KEYS = new Set(["file_data", "file_id", "filename"]);

function withCacheControl(
  block: ContentBlock,
  source: ContentBlock,
  preserveCacheControl: boolean
): ContentBlock {
  return preserveCacheControl && source.cache_control !== undefined
    ? { ...block, cache_control: source.cache_control }
    : block;
}

// Strip internal metadata and `signature` always; strip `cache_control` unless the provider
// honors OpenAI-format cache breakpoints and preservation was requested (#2069). Returns
// the same reference when the block is already clean.
function cleanContentBlock(block: ContentBlock, preserveCacheControl: boolean): ContentBlock {
  const stripped = stripInternalContentBlockMetadata(block);
  if (!("signature" in stripped) && (preserveCacheControl || !("cache_control" in stripped))) {
    return stripped;
  }
  const { signature, cache_control, ...rest } = stripped;
  return preserveCacheControl && cache_control !== undefined ? { ...rest, cache_control } : rest;
}

// Readable text stand-in for a block the message role cannot carry (never a base64 dump).
function fallbackTextBlock(block: ContentBlock, preserveCacheControl: boolean): ContentBlock {
  return withCacheControl(
    { type: "text", text: describeUnsupportedBlockFallback(block) },
    block,
    preserveCacheControl
  );
}

function toolResultTextBlock(block: ContentBlock): ContentBlock | null {
  const resultContent = block.content ?? block.text ?? block.output ?? "";
  const resultText =
    typeof resultContent === "string"
      ? resultContent
      : Array.isArray(resultContent)
        ? resultContent
            .filter((c) => c?.type === "text")
            .map((c) => c.text)
            .join("\n")
        : JSON.stringify(resultContent);
  if (typeof resultText !== "string" || resultText.length === 0) return null;
  return {
    type: "text",
    text: `[Tool Result: ${block.tool_use_id ?? block.id ?? "unknown"}]\n${resultText}`,
  };
}

// The internal `file_url` block (a /v1beta non-image `fileData` part) is not an OpenAI
// Chat content type (HTTP 400): on a user turn an inline data: URI becomes a `file` part,
// any remote reference (https, gs://, files/...) a text fallback. Never fetches.
function toOpenAIFileUrlBlock(block: ContentBlock, preserveCacheControl: boolean): ContentBlock {
  const info = readFileUrlBlock(block) ?? { url: "" };
  const converted = isDataUri(info.url)
    ? { type: "file", file: { file_data: info.url } }
    : { type: "text", text: formatFileUrlFallback(info.url, info.mime) };
  return withCacheControl(converted, block, preserveCacheControl);
}

// OpenAI `file`, foreign `document` and Responses `input_file` on a user turn: a Chat
// `file` part when there is `file_data` / `file_id`, the legacy `[name]\ncontent` text
// for inline text files, and readable text for a remote-only URL (Chat `file` parts
// cannot reference one).
function toOpenAIUserFileBlock(block: ContentBlock, preserveCacheControl: boolean): ContentBlock {
  const nested =
    block.type === "document" ? (block.document ?? block.file) : (block.file ?? block.document);
  const file = block.type === "input_file" ? block : isContentBlock(nested) ? nested : {};
  const url = nonEmptyString(file.file_url) ?? nonEmptyString(file.url);
  let fileData =
    nonEmptyString(file.file_data) ??
    nonEmptyString(file.data) ??
    (url && isDataUri(url) ? url : undefined);
  const source = isContentBlock(block.source) ? block.source : null;
  if (!fileData && source?.type === "base64" && nonEmptyString(source.data)) {
    const mime = normalizeBaseMimeType(source.media_type);
    if (mime) fileData = `data:${mime};base64,${source.data}`;
  }
  const fileId = nonEmptyString(file.file_id);
  if (!fileData && !fileId && !url) {
    const fileContent = file.content ?? file.text ?? block.content ?? block.text;
    const fileName = file.name ?? block.name ?? "attachment";
    if (typeof fileContent === "string" && fileContent.length > 0) {
      return { type: "text", text: `[${fileName}]\n${fileContent}` };
    }
  }
  if (!fileData && !fileId) return fallbackTextBlock(block, preserveCacheControl);
  if (block.type === "file" && file === block.file) {
    if (Object.keys(file).every((key) => OPENAI_FILE_KEYS.has(key))) {
      return cleanContentBlock(block, preserveCacheControl);
    }
  }
  const filename = nonEmptyString(file.filename) ?? nonEmptyString(file.name);
  const cleanFile = {
    ...(fileData ? { file_data: fileData } : {}),
    ...(fileId ? { file_id: fileId } : {}),
    ...(filename ? { filename } : {}),
  };
  return withCacheControl({ type: "file", file: cleanFile }, block, preserveCacheControl);
}

// AI-SDK `{ image: "data:..." | "https://..." }`, Claude `{ source }` and Responses
// `input_image` → the image URL a Chat `image_url` part can carry ("" when none).
function userImageUrl(block: ContentBlock): string {
  const candidate =
    block.type === "input_image"
      ? isContentBlock(block.image_url)
        ? block.image_url.url
        : block.image_url
      : block.image;
  if (typeof candidate === "string") {
    const url = candidate.trim();
    if (parseBase64DataUri(url) || HTTP_URL_RE.test(url)) return url;
  }
  const source = isContentBlock(block.source) ? block.source : null;
  if (source?.type === "base64" && nonEmptyString(source.data)) {
    const mime = normalizeBaseMimeType(source.media_type);
    if (mime) return `data:${mime};base64,${source.data}`;
  }
  const sourceUrl = typeof source?.url === "string" ? source.url.trim() : "";
  return source?.type === "url" && HTTP_URL_RE.test(sourceUrl) ? sourceUrl : "";
}

function toOpenAIUserImageBlock(block: ContentBlock, preserveCacheControl: boolean): ContentBlock {
  const url = userImageUrl(block);
  if (!url) return fallbackTextBlock(block, preserveCacheControl);
  const imageUrl = block.detail !== undefined ? { url, detail: block.detail } : { url };
  return withCacheControl({ type: "image_url", image_url: imageUrl }, block, preserveCacheControl);
}

// `audio_url` carrying a base64 WAV / MP3 data: URI → Chat `input_audio`; a remote URL or
// any other audio → readable text.
function toOpenAIUserAudioBlock(block: ContentBlock, preserveCacheControl: boolean): ContentBlock {
  const raw = isContentBlock(block.audio_url) ? block.audio_url.url : block.audio_url;
  const parsed = block.type === "audio_url" ? parseBase64DataUri(raw) : null;
  const format = parsed ? INPUT_AUDIO_FORMATS.get(parsed.baseMime) : undefined;
  if (!parsed || !format) return fallbackTextBlock(block, preserveCacheControl);
  return withCacheControl(
    { type: "input_audio", input_audio: { data: parsed.data, format } },
    block,
    preserveCacheControl
  );
}

interface PartOptions {
  preserveCacheControl: boolean;
  preserveVideoUrl: boolean;
}

// User turns: only `text`, `image_url`, `input_audio`, `file` (+ opt-in `video_url`).
function normalizeUserPart(part: unknown, opts: PartOptions): unknown {
  if (typeof part === "string") return part ? { type: "text", text: part } : null;
  if (!isContentBlock(part)) return null;
  const { preserveCacheControl } = opts;
  switch (part.type) {
    case "text":
    case "image_url":
    case "input_audio":
      return cleanContentBlock(part, preserveCacheControl);
    case "video_url":
      return opts.preserveVideoUrl ? cleanContentBlock(part, preserveCacheControl) : null;
    case "file":
    case "document":
    case "input_file":
      return toOpenAIUserFileBlock(part, preserveCacheControl);
    case "file_url":
      return toOpenAIFileUrlBlock(part, preserveCacheControl);
    case "image":
    case "input_image":
      return toOpenAIUserImageBlock(part, preserveCacheControl);
    case "audio_url":
    case "audio":
      return toOpenAIUserAudioBlock(part, preserveCacheControl);
    case "tool_result":
      return toolResultTextBlock(part);
    case "thinking":
    case "redacted_thinking":
    case "tool_use":
      return null;
    default:
      return nonEmptyString(part.text) ? { type: "text", text: part.text } : null;
  }
}

// Assistant turns (with or without tool_calls): only `text` / `refusal`; every media or
// foreign block becomes readable text (thinking is lifted out by the caller).
function normalizeAssistantPart(part: unknown, opts: PartOptions): unknown {
  if (typeof part === "string") return part ? { type: "text", text: part } : null;
  if (!isContentBlock(part)) return null;
  switch (part.type) {
    case "text":
    case "refusal":
      return cleanContentBlock(part, opts.preserveCacheControl);
    case "thinking":
    case "redacted_thinking":
    case "tool_use":
      return null;
    case "tool_result":
      return toolResultTextBlock(part);
    default:
      return fallbackTextBlock(part, opts.preserveCacheControl);
  }
}

// System / developer / tool turns: only `text` (a data: `file_url` included).
function normalizeTextOnlyPart(part: unknown, opts: PartOptions): unknown {
  if (typeof part === "string") return { type: "text", text: part };
  if (!isContentBlock(part)) return null;
  switch (part.type) {
    case "text":
      return cleanContentBlock(part, opts.preserveCacheControl);
    case "thinking":
    case "redacted_thinking":
    case "tool_use":
      return null;
    case "tool_result":
      return toolResultTextBlock(part);
    default:
      return fallbackTextBlock(part, opts.preserveCacheControl);
  }
}

const isEmptyTextBlock = (block: unknown): boolean =>
  isContentBlock(block) && block.type === "text" && block.text === "";

// Normalize every part; returns the same array when every part was already clean.
function normalizeContentArray(
  content: unknown[],
  normalize: (part: unknown) => unknown,
  skipEmptyText: boolean
): unknown[] {
  const out: unknown[] = [];
  let changed = false;
  for (const part of content) {
    const next = normalize(part);
    if (next === null || (skipEmptyText && isEmptyTextBlock(next))) {
      changed = true;
      continue;
    }
    if (next !== part) changed = true;
    out.push(next);
  }
  return changed ? out : content;
}

// Last `thinking` block's text (OpenAI extended thinking → `reasoning_content`).
function lastThinkingText(content: unknown[]): string | null {
  let thinkingText: string | null = null;
  for (const block of content) {
    if (isContentBlock(block) && block.type === "thinking") {
      thinkingText = String(block.thinking || block.text || "");
    }
  }
  return thinkingText;
}

// Role-aware content normalization. Non-mutating: a changed message is a new object and
// an already-valid content array keeps its reference.
function normalizeMessageContent(msg, isToolCallTurn: boolean, opts: PartOptions) {
  const content: unknown[] = msg.content;
  if (msg.role === "tool" || msg.role === "system" || msg.role === "developer") {
    const normalized = normalizeContentArray(
      content,
      (part) => normalizeTextOnlyPart(part, opts),
      msg.role !== "tool"
    );
    if (normalized === content) return msg;
    return { ...msg, content: normalized.length > 0 ? normalized : [emptyTextBlock()] };
  }
  if (msg.role === "assistant") {
    const normalized = normalizeContentArray(
      content,
      (part) => normalizeAssistantPart(part, opts),
      !isToolCallTurn
    );
    if (isToolCallTurn) {
      // A tool-call turn's content may be empty: never emit an empty part array.
      if (normalized === content) return msg;
      return { ...msg, content: normalized.length > 0 ? normalized : "" };
    }
    const thinkingText = lastThinkingText(content);
    const next =
      normalized === content
        ? msg
        : { ...msg, content: normalized.length > 0 ? normalized : [emptyTextBlock()] };
    return thinkingText ? { ...next, reasoning_content: thinkingText } : next;
  }
  const normalized = normalizeContentArray(content, (part) => normalizeUserPart(part, opts), true);
  if (normalized === content) return msg;
  return { ...msg, content: normalized.length > 0 ? normalized : [emptyTextBlock()] };
}

// Filter messages to OpenAI standard format
// Remove: redacted_thinking, and other non-OpenAI blocks
// Convert: thinking blocks → reasoning_content on the message
export interface FilterToOpenAIFormatOptions {
  /** Keep `cache_control` on content blocks (providers that honor OpenAI-format breakpoints). */
  preserveCacheControl?: boolean;
  /** Keep Moonshot's non-standard `video_url` content block. */
  preserveVideoUrl?: boolean;
  /** Keep `reasoning_content` on tool-call assistant turns (reasoning-replay providers). */
  preserveReasoningContent?: boolean;
  /**
   * Keep `reasoning_details` (minus Gemini signatures) for models whose interleaved
   * reasoning field is `reasoning_details`; strict Chat Completions targets reject it.
   */
  preserveReasoningDetails?: boolean;
  /** Keep the `developer` role (targets that accept it); otherwise it is lowered to `system`. */
  preserveDeveloperRole?: boolean;
  /** Keep validated Mistral Vibe `metadata.call_type` values for `mistral-vibe` (#57). */
  preserveMistralVibeCallType?: boolean;
}

/**
 * Shallow request-body copy that also keeps non-enumerable own properties — the
 * in-memory side channels (`_toolNameMap`, `_namespaceToolIdentityMap`) a plain spread drops.
 */
export function copyRequestBody<T extends object>(body: T): T {
  const copy = { ...body };
  for (const key of Reflect.ownKeys(body)) {
    if (!Object.prototype.propertyIsEnumerable.call(body, key)) {
      Object.defineProperty(copy, key, Object.getOwnPropertyDescriptor(body, key)!);
    }
  }
  return copy;
}

// Non-mutating: the caller's body, messages, tools and reasoning_details stay untouched.
export function filterToOpenAIFormat(input, opts: FilterToOpenAIFormatOptions = {}) {
  // #2069 — when the routed provider honors OpenAI-format cache_control
  // breakpoints (DashScope/alibaba, Xiaomi MiMo, etc.) and preservation was
  // requested upstream, keep the `cache_control` field on each content block
  // instead of destructuring it away. `signature` is always stripped.
  const preserveCacheControl = opts?.preserveCacheControl === true;
  // Moonshot's native Chat API extends OpenAI content blocks with `video_url`.
  // Keep that extension opt-in so generic OpenAI-compatible providers still
  // receive only the standard allowlist below.
  const preserveVideoUrl = opts?.preserveVideoUrl === true;
  // #4849 strips reasoning_content from tool-call assistant turns to stop O(n^2)
  // context growth — but reasoning-replay providers (DeepSeek V4, Kimi K2, etc.)
  // REQUIRE the client's reasoning_content to be passed back, so keep it for them
  // (the caller sets this when the routed model needs reasoning replay).
  const preserveReasoningContent = opts?.preserveReasoningContent === true;
  const preserveReasoningDetails = opts?.preserveReasoningDetails === true;
  const preserveDeveloperRole = opts?.preserveDeveloperRole === true;
  if (!input.messages || !Array.isArray(input.messages)) return input;
  const body = copyRequestBody(input);
  const partOptions: PartOptions = { preserveCacheControl, preserveVideoUrl };

  body.messages = body.messages.map((msg) => {
    // Normalize OpenAI Responses-style `developer` role to `system` — many
    // OpenAI-compatible providers reject `developer` (ported from
    // decolua/9router#1011). Skipped when the role normalizer decided the
    // target accepts `developer` (provider allowlist / per-model compat toggle).
    if (msg.role === "developer" && !preserveDeveloperRole) msg = { ...msg, role: "system" };
    msg = stripGeminiReplayMetadata(msg);
    // Strict Chat Completions targets (openai, xai, grok-cli, OpenAI-compatible) reject
    // `reasoning_details` with 400; only reasoning_details-interleaved models keep it.
    if (!preserveReasoningDetails && isContentBlock(msg) && "reasoning_details" in msg) {
      const { reasoning_details, ...withoutDetails } = msg;
      msg = withoutDetails;
    }

    // Every content array honors its role's wire schema (strings / null stay as-is).
    const isToolCallTurn = msg.role === "assistant" && !!msg.tool_calls;
    if (Array.isArray(msg.content)) {
      msg = normalizeMessageContent(msg, isToolCallTurn, partOptions);
    }

    // Tool-call assistant turns drop reasoning_content — reasoning blobs inflate
    // context on every subsequent agentic turn (O(n^2)). Exception: reasoning-replay
    // providers must keep client-provided reasoning_content (they 400 without it).
    if (isToolCallTurn && !preserveReasoningContent && msg.reasoning_content !== undefined) {
      const { reasoning_content, ...cleanMsg } = msg;
      return cleanMsg;
    }
    return msg;
  });

  // Filter out messages with only empty text (but NEVER filter tool messages)
  body.messages = body.messages.filter((msg) => {
    // Always keep tool messages
    if (msg.role === "tool") return true;
    // Always keep assistant messages with tool_calls
    if (msg.role === "assistant" && msg.tool_calls) return true;
    // Moonshot partial assistant messages are output prefixes, and an empty
    // prefix is valid when `name` supplies the constrained value.
    if (msg.role === "assistant" && msg.partial === true) return true;

    if (typeof msg.content === "string") return msg.content.trim() !== "";
    if (Array.isArray(msg.content)) {
      return msg.content.some((b) => (b.type === "text" && b.text?.trim()) || b.type !== "text");
    }
    return true;
  });

  // Normalize tools to OpenAI format (from Claude, Gemini, etc.)
  if (body.tools && Array.isArray(body.tools) && body.tools.length > 0) {
    body.tools = body.tools
      .map((tool) => {
        // Already OpenAI format
        if (tool.type === "function" && tool.function) return tool;

        // Claude format: {name, description, input_schema}
        if (tool.name && (tool.input_schema || tool.description)) {
          return {
            type: "function",
            function: {
              name: tool.name,
              // Coerce: strict upstream validators (NVIDIA NIM, Codex) reject
              // non-string descriptions. Ports decolua/9router#397.
              description: String(tool.description ?? ""),
              parameters: tool.input_schema || { type: "object", properties: {} },
            },
          };
        }

        // Gemini format: {functionDeclarations: [{name, description, parameters}]}
        if (tool.functionDeclarations && Array.isArray(tool.functionDeclarations)) {
          return tool.functionDeclarations.map((fn) => ({
            type: "function",
            function: {
              name: fn.name,
              description: String(fn.description ?? ""),
              parameters: fn.parameters || { type: "object", properties: {} },
            },
          }));
        }

        return tool;
      })
      .flat();
  }

  // Native /v1beta hints with no OpenAI equivalent: allowedFunctionNames keeps only the
  // allowed (normalized) tools (dropping tools + tool_choice when none remain), and a
  // response format with no portable response_format becomes system guidance. Must run
  // before the Gemini hints are deleted below. Non-mutating on the caller's arrays.
  const hinted = applyGeminiV1betaHintsForNonGemini(body);
  if (hinted !== body) {
    for (const key of ["tools", "tool_choice", "messages"]) {
      if (key in hinted) body[key] = hinted[key];
      else delete body[key];
    }
  }

  // Remove empty tools array (some providers like QWEN reject it)
  if (body.tools && Array.isArray(body.tools) && body.tools.length === 0) {
    delete body.tools;
  }

  // Strip Claude-specific fields that OpenAI-compatible providers reject.
  // For `mistral-vibe`, preserve ONLY a validated Vibe `metadata.call_type` value so
  // `MistralVibeExecutor` can emit the caller's attribution type without leaking other keys.
  const preservedCallType =
    opts?.preserveMistralVibeCallType === true &&
    body.metadata &&
    typeof body.metadata === "object" &&
    !Array.isArray(body.metadata) &&
    typeof (body.metadata as Record<string, unknown>).call_type === "string" &&
    MISTRAL_VIBE_CALL_TYPES.has((body.metadata as Record<string, unknown>).call_type as string)
      ? ((body.metadata as Record<string, unknown>).call_type as string)
      : null;
  delete body.metadata;
  if (preservedCallType) {
    body.metadata = { call_type: preservedCallType };
  }
  delete body.anthropic_version;
  // Codex clients send a top-level `client_metadata` object; OpenAI rejects it
  // with 400 "Unknown parameter: 'client_metadata'" (9router#1157).
  delete body.client_metadata;
  // Native /v1beta hints only serve Gemini-family egress (never an OpenAI target).
  deleteGeminiV1betaHints(body);

  // Map max_output_tokens (from Vercel AI SDK) to max_tokens logic
  if (body.max_output_tokens !== undefined) {
    if (body.max_tokens === undefined) {
      body.max_tokens = body.max_output_tokens;
    }
    delete body.max_output_tokens;
  }

  // Normalize tool_choice to OpenAI format
  if (body.tool_choice && typeof body.tool_choice === "object") {
    const choice = body.tool_choice;
    // Claude format: {type: "auto|required-tool|tool", name?: "..."}
    if (choice.type === "auto") {
      body.tool_choice = "auto";
    } else if (choice.type === CLAUDE_TOOL_CHOICE_REQUIRED) {
      body.tool_choice = "required";
    } else if (choice.type === "tool" && choice.name) {
      body.tool_choice = { type: "function", function: { name: choice.name } };
    }
  }

  return body;
}
