/**
 * Translator: OpenAI Chat Completions -> OpenAI Responses API
 *
 * Extracted verbatim from openai-responses.ts. Registration stays in the host.
 */
import { isOpenAIResponsesStoreEnabled } from "@/lib/providers/requestDefaults";
import { isInternalReasoningPlaceholder } from "../../../utils/reasoningPlaceholder.ts";
import { getReadableReasoningValue } from "../../../utils/reasoningFields.ts";
import { normalizeBaseMimeType, parseBase64DataUri } from "../../helpers/dataUri.ts";
import { applyGeminiV1betaHintsForNonGemini } from "../../helpers/geminiV1betaHints.ts";
import {
  describeMediaFallback,
  describeUnsupportedBlockFallback,
  fileUrlFallbackText,
  formatFileUrlFallback,
  isDataUri,
  readFileUrlBlock,
} from "../../helpers/internalContentMetadata.ts";
import { generateToolCallId } from "../../helpers/toolCallHelper.ts";
import {
  JsonRecord,
  RESPONSES_STORE_MARKER,
  toRecord,
  toArray,
  toString,
  clampCallId,
  imageUrlToText,
  normalizeVerbosity,
  normalizeResponsesReasoningEffort,
} from "./helpers.ts";

// A Chat-Completions client can only express reasoning via the top-level
// `reasoning_effort` hint; it has no way to request a reasoning summary. When we
// promote that hint to the Responses API's `reasoning.effort`, default the
// summary (plus the encrypted-content include that actually streams it) so a
// downstream chat client still sees a thinking stream instead of an empty
// summary. Mirrors the Codex executor's `ensureCodexReasoningSummary`. An
// explicit `reasoning` object from a Responses-shaped client is preserved as-is.
const DEFAULT_RESPONSES_REASONING_SUMMARY = "auto";
const RESPONSES_REASONING_ENCRYPTED_CONTENT_INCLUDE = "reasoning.encrypted_content";

// Chat Completions JSON `response_format` → Responses API `text.format`.
// Merges into any existing `result.text` (e.g. verbosity) so structured-output schemas from
// Chat clients survive the translation to the Responses/Codex upstream (#5933).
function mapChatResponseFormatToResponsesText(body: JsonRecord, result: JsonRecord): void {
  const responseFormat = toRecord(body.response_format);
  if (responseFormat.type === "json_object") {
    result.text = { ...toRecord(result.text), format: { type: "json_object" } };
    return;
  }
  if (responseFormat.type !== "json_schema") return;

  const jsonSchema = toRecord(responseFormat.json_schema);
  if (jsonSchema.schema === undefined) return;

  const existingText = toRecord(result.text);
  const format: JsonRecord = {
    type: "json_schema",
    name: toString(jsonSchema.name, "codex_output_schema"),
    schema: jsonSchema.schema,
  };
  if (jsonSchema.description !== undefined) format.description = jsonSchema.description;
  if (jsonSchema.strict !== undefined) format.strict = jsonSchema.strict;

  result.text = { ...existingText, format };
}

// Chat `file_url` part (the /v1beta non-image fileData shape) → Responses input part:
// a fetchable http(s) URL → `input_file.file_url`, a data: URI → `input_file.file_data`.
// gs:// / Files API URIs have no Responses equivalent and become `input_text` (never a
// raw `file_url` part, which the Responses API rejects).
function responsesFileUrlPart(part: JsonRecord): JsonRecord | null {
  const info = readFileUrlBlock(part);
  if (!info) return null;
  if (/^https?:\/\//i.test(info.url)) return { type: "input_file", file_url: info.url };
  if (isDataUri(info.url)) return { type: "input_file", file_data: info.url };
  return { type: "input_text", text: formatFileUrlFallback(info.url, info.mime) };
}

const HTTP_URL_RE = /^https?:\/\//i;

const nonEmptyString = (value: unknown): string | undefined =>
  typeof value === "string" && value ? value : undefined;

const withDetail = (part: JsonRecord, detail: unknown): JsonRecord =>
  detail !== undefined ? { ...part, detail } : part;

// AI-SDK `image` (base64 data: URI or http(s) URL) and Claude `image.source` → input_image;
// anything else (e.g. a non-base64 data: URI) is not an image reference → input_text.
function responsesImagePart(part: JsonRecord): JsonRecord {
  if (typeof part.image === "string") {
    // AI SDK-style image part: { type: "image", image: "data:...;base64,..." } (#1330)
    if (parseBase64DataUri(part.image) !== null) {
      return {
        type: "input_image",
        image_url: part.image,
        detail: part.detail !== undefined ? part.detail : "auto",
      };
    }
    const url = part.image.trim();
    if (HTTP_URL_RE.test(url)) {
      return withDetail({ type: "input_image", image_url: url }, part.detail);
    }
  }
  const source = toRecord(part.source);
  const data = nonEmptyString(source.data);
  const mime = normalizeBaseMimeType(source.media_type);
  if (source.type === "base64" && data && mime) {
    return withDetail(
      { type: "input_image", image_url: `data:${mime};base64,${data}` },
      part.detail
    );
  }
  const sourceUrl = toString(source.url).trim();
  if (source.type === "url" && HTTP_URL_RE.test(sourceUrl)) {
    return withDetail({ type: "input_image", image_url: sourceUrl }, part.detail);
  }
  return { type: "input_text", text: describeMediaFallback(part) ?? "[Attached image]" };
}

// OpenAI `file`, Gemini-style `document` and Responses `input_file` → input_file, mapping
// the bare `data` / `url` fields too (#2515). `input_file.file_url` only takes http(s): a
// data: URI moves to `file_data`, and a gs:// / Files API reference with no data / id
// keeps its reference as input_text.
function responsesFilePart(part: JsonRecord): JsonRecord {
  const file =
    part.type === "input_file"
      ? part
      : toRecord(
          part.type === "document" ? (part.document ?? part.file) : (part.file ?? part.document)
        );
  let fileData = nonEmptyString(file.file_data) ?? nonEmptyString(file.data);
  let fileUrl = nonEmptyString(file.file_url) ?? nonEmptyString(file.url);
  if (fileUrl && isDataUri(fileUrl)) {
    fileData = fileData ?? fileUrl;
    fileUrl = undefined;
  } else if (fileUrl && !HTTP_URL_RE.test(fileUrl.trim())) {
    fileUrl = undefined;
  }
  const fileId = nonEmptyString(file.file_id);
  if (!fileData && !fileId && !fileUrl) {
    const content = file.content ?? file.text;
    if (typeof content === "string" && content.length > 0) {
      return { type: "input_text", text: `[${toString(file.name, "attachment")}]\n${content}` };
    }
    return { type: "input_text", text: describeMediaFallback(part) ?? "[Attached file]" };
  }
  const fileResult: JsonRecord = { type: "input_file" };
  if (fileData) fileResult.file_data = fileData;
  if (fileId) fileResult.file_id = fileId;
  if (fileUrl) fileResult.file_url = fileUrl;
  if (file.filename !== undefined) fileResult.filename = file.filename;
  else if (file.name !== undefined) fileResult.filename = file.name;
  return fileResult;
}

/**
 * One Chat content part → a Responses user / tool-output part: only `input_text`,
 * `input_image` or `input_file`, never internal metadata. Audio (`input_audio`,
 * `audio_url`) and any other block become readable `input_text` (no base64 dump).
 */
export function toResponsesInputPart(contentValue: unknown): JsonRecord {
  if (typeof contentValue === "string") return { type: "input_text", text: contentValue };
  const part = toRecord(contentValue);
  switch (part.type) {
    case "text":
    case "input_text":
      return { type: "input_text", text: toString(part.text) };
    case "image_url": {
      const imgUrl = part.image_url;
      const url = typeof imgUrl === "string" ? imgUrl : toString(toRecord(imgUrl).url);
      if (!url) return { type: "input_text", text: describeMediaFallback(part) ?? "[Image]" };
      const detail = typeof imgUrl === "object" ? toRecord(imgUrl).detail : undefined;
      return withDetail({ type: "input_image", image_url: url }, detail);
    }
    case "input_image": {
      const imageUrl = typeof part.image_url === "string" ? part.image_url : undefined;
      const fileId = nonEmptyString(part.file_id);
      if (!imageUrl && !fileId) {
        return { type: "input_text", text: describeMediaFallback(part) ?? "[Attached image]" };
      }
      const imgResult: JsonRecord = { type: "input_image" };
      if (imageUrl) imgResult.image_url = imageUrl;
      if (fileId) imgResult.file_id = fileId;
      return withDetail(imgResult, part.detail);
    }
    case "image":
      return responsesImagePart(part);
    case "file":
    case "document":
    case "input_file":
      return responsesFilePart(part);
    case "file_url":
      return responsesFileUrlPart(part) as JsonRecord;
    default:
      return { type: "input_text", text: describeUnsupportedBlockFallback(part) };
  }
}

/**
 * One Chat content part → a Responses assistant part: only `output_text` or `refusal`
 * (null for thinking, which is emitted as a reasoning item, and for tool_use, which is
 * carried by tool_calls). Media becomes readable text (never a base64 dump).
 */
export function toResponsesAssistantPart(contentValue: unknown): JsonRecord | null {
  if (typeof contentValue === "string") return { type: "output_text", text: contentValue };
  const part = toRecord(contentValue);
  switch (part.type) {
    case "text":
    case "output_text":
    case "input_text":
      return { type: "output_text", text: toString(part.text) };
    case "refusal":
      return { type: "refusal", refusal: toString(part.refusal) };
    case "thinking":
    case "redacted_thinking":
    case "tool_use":
      return null;
    case "image_url": {
      const url = imageUrlToText(part.image_url);
      if (url && !isDataUri(url)) return { type: "output_text", text: `[Image: ${url}]` };
      return { type: "output_text", text: describeMediaFallback(part) ?? "[Image]" };
    }
    case "file_url":
      return { type: "output_text", text: fileUrlFallbackText(part) ?? "[Attached file]" };
    default:
      return { type: "output_text", text: describeUnsupportedBlockFallback(part) };
  }
}

// Flatten a Chat-Completions content block into the single string the Responses
// API `instructions` field takes. `instructions` is a string, not a part array,
// so the text parts are joined; anything non-textual has no representation there
// and is dropped, exactly as a string-only client would have sent it.
function buildInstructionsText(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  return buildResponsesTextParts(content)
    .map((partValue) => toString(toRecord(partValue).text))
    .filter((text) => text.length > 0)
    .join("\n\n");
}

// Convert a Chat-Completions content block (string or text-part array) into the
// Responses API `input_text` part array used by message input items.
function buildResponsesTextParts(content: unknown): unknown[] {
  if (typeof content === "string") {
    return [{ type: "input_text", text: content }];
  }
  if (Array.isArray(content)) {
    const parts: unknown[] = [];
    for (const partValue of content) {
      // A bare string inside the content array is a real text instruction
      // (e.g. a harness-injected system reminder), not a structured part.
      // Silently dropping it lost the instruction (#6954 follow-up).
      if (typeof partValue === "string") {
        parts.push({ type: "input_text", text: partValue });
        continue;
      }
      const part = toRecord(partValue);
      if (part.type === "text" || typeof part.text === "string") {
        parts.push({ type: "input_text", text: toString(part.text) });
        continue;
      }
      // Media in a system / developer turn keeps a readable reference (never base64).
      const mediaText = describeMediaFallback(part);
      if (mediaText !== null) parts.push({ type: "input_text", text: mediaText });
    }
    return parts.length > 0 ? parts : [{ type: "input_text", text: "" }];
  }
  return [{ type: "input_text", text: "" }];
}

export function openaiToOpenAIResponsesRequest(
  model: unknown,
  body: unknown,
  stream: unknown,
  credentials: unknown
): unknown {
  void stream;

  // Native /v1beta hints: expose only the allowed tools and carry a non-portable response
  // format as system guidance (shallow copy).
  const root = toRecord(applyGeminiV1betaHintsForNonGemini(body));
  const credentialRecord = toRecord(credentials);
  const storeEnabled = isOpenAIResponsesStoreEnabled(credentialRecord.providerSpecificData);
  const result: JsonRecord = {
    model,
    input: [],
    stream: true,
  };
  if (!storeEnabled) {
    result.store = false;
  }

  const input = result.input as JsonRecord[];

  // Extract first system message as instructions
  let hasSystemMessage = false;
  const messages = toArray(root.messages);

  for (const messageValue of messages) {
    const msg = toRecord(messageValue);
    const role = toString(msg.role);

    if (role === "system" || role === "developer") {
      if (!hasSystemMessage) {
        // A content-part array is valid Chat Completions for `system` too, and
        // clients that cache their prompt (Anthropic `cache_control`) always
        // send that shape. Reading only the string case turned the entire
        // system prompt into "" — accepted upstream, so the model answered
        // with no instructions at all and nothing in the response said so.
        result.instructions = buildInstructionsText(msg.content);
        hasSystemMessage = true;
        continue;
      }
      // Mid-conversation system/developer turns (e.g. harness-injected reminders
      // from Claude Code) must survive as developer-role input items. The
      // Responses API supports the `developer` role for exactly this; mapping
      // them to `assistant` misattributes harness instructions as model output,
      // and silently dropping them loses them entirely (#6954).
      input.push({
        type: "message",
        role: "developer",
        content: buildResponsesTextParts(msg.content),
        status: "completed",
      });
      continue;
    }

    // Convert user messages
    if (role === "user") {
      const content =
        typeof msg.content === "string"
          ? [{ type: "input_text", text: msg.content }]
          : Array.isArray(msg.content)
            ? msg.content.map(toResponsesInputPart)
            : [{ type: "input_text", text: "" }];

      input.push({
        type: "message",
        role: "user",
        content,
        status: "completed",
      });
    }

    // Convert assistant messages
    if (role === "assistant") {
      const reasoning = getReadableReasoningValue(msg).trim();
      if (reasoning && !isInternalReasoningPlaceholder(reasoning)) {
        // Compatibility is decided before protocol translation; this adapter
        // only encodes the surviving portable plaintext state.
        input.push({
          type: "reasoning",
          content: [{ type: "reasoning_text", text: reasoning }],
          // Strict Responses-API upstreams (e.g. opencode/zen) require `summary`
          // on every `input[]` item of type "reasoning", plaintext or opaque —
          // omitting it rejects the request with `input[N] missing required
          // field summary`. This item is always freshly built from a chat
          // client's plaintext reasoning, so there is no source summary to
          // preserve; default to an empty array like the replay sanitizer does
          // for opaque items in reasoningInputPolicy.ts (#11108).
          summary: [],
        });
      }

      // Thinking blocks remain display-only here. They do not prove that the
      // selected target accepts their provider-specific replay representation.
      // Build assistant output content
      const outputContent: unknown[] = [];
      if (typeof msg.content === "string" && msg.content) {
        outputContent.push({ type: "output_text", text: msg.content });
      } else if (Array.isArray(msg.content)) {
        for (const contentValue of msg.content) {
          // Reasoning already moved above (thinking parts map to null).
          const outputPart = toResponsesAssistantPart(contentValue);
          if (outputPart) outputContent.push(outputPart);
        }
      }

      // Only add assistant message if content exists
      if (outputContent.length > 0) {
        input.push({
          type: "message",
          role: "assistant",
          content: outputContent,
          status: "completed",
        });
      }

      // Convert tool_calls to function_call items
      if (Array.isArray(msg.tool_calls)) {
        for (const toolCallValue of msg.tool_calls) {
          const toolCall = toRecord(toolCallValue);
          const fn = toRecord(toolCall.function);
          // Skip tool calls with empty names to avoid infinite placeholder_tool loops
          const fnName = toString(fn.name).trim();
          if (!fnName) {
            continue;
          }
          input.push({
            type: "function_call",
            call_id: clampCallId(toString(toolCall.id).trim() || generateToolCallId()),
            name: fnName,
            arguments: toString(fn.arguments, "{}"),
            status: "completed",
          });
        }
      }

      // Handle deprecated function_call field (pre-tool_calls API)
      if (msg.function_call && !msg.tool_calls) {
        const fc = toRecord(msg.function_call);
        const fnName = toString(fc.name).trim();
        if (fnName) {
          input.push({
            type: "function_call",
            call_id: clampCallId(`call_${fnName}`),
            name: fnName,
            arguments: toString(fc.arguments, "{}"),
            status: "completed",
          });
        }
      }
    }

    // Convert tool results
    if (role === "tool") {
      input.push({
        type: "function_call_output",
        call_id: clampCallId(toString(msg.tool_call_id).trim()),
        output:
          typeof msg.content === "string"
            ? msg.content
            : Array.isArray(msg.content)
              ? msg.content.map(toResponsesInputPart)
              : String(msg.content ?? ""),
        status: "completed",
      });
    }

    // Handle deprecated function role messages
    if (role === "function") {
      input.push({
        type: "function_call_output",
        call_id: clampCallId(`call_${toString(msg.name).trim()}`),
        output: typeof msg.content === "string" ? msg.content : String(msg.content ?? ""),
        status: "completed",
      });
    }
  }

  // Filter orphaned function_call_output items (no matching function_call)
  // This happens when Claude Code compaction removes messages but leaves tool results
  const knownCallIds = new Set(
    input
      .filter(
        (item: { type?: string; call_id?: string }) => item.type === "function_call" && item.call_id
      )
      .map((item: { type?: string; call_id?: string }) => item.call_id)
  );
  result.input = input.filter((item: { type?: string; call_id?: string }) => {
    if (item.type === "function_call_output" && item.call_id) {
      return knownCallIds.has(item.call_id);
    }
    return true;
  });

  // If no system message, keep empty instructions
  if (!hasSystemMessage) {
    result.instructions = "";
  }

  // Convert tools format
  if (Array.isArray(root.tools)) {
    result.tools = root.tools.map((toolValue) => {
      const tool = toRecord(toolValue);
      if (tool.type === "function") {
        const fn = toRecord(tool.function);
        const name = toString(fn.name);
        return {
          type: "function",
          name,
          description: toString(fn.description),
          parameters: fn.parameters,
          strict: fn.strict,
        };
      }
      return toolValue;
    });
  }

  // Translate tool_choice: Chat {type,function:{name}} → Responses {type,name}
  if (root.tool_choice !== undefined) {
    if (typeof root.tool_choice === "string") {
      result.tool_choice = root.tool_choice;
    } else if (typeof root.tool_choice === "object" && !Array.isArray(root.tool_choice)) {
      const tc = toRecord(root.tool_choice);
      if (tc.type === "function" && tc.function) {
        const fn = toRecord(tc.function);
        result.tool_choice = { type: "function", name: fn.name };
      } else {
        result.tool_choice = root.tool_choice;
      }
    } else {
      result.tool_choice = root.tool_choice;
    }
  }

  // Pass through relevant fields
  if (root.previous_response_id !== undefined) {
    result.previous_response_id = root.previous_response_id;
  }
  if (root.prompt_cache_key !== undefined) {
    result.prompt_cache_key = root.prompt_cache_key;
  }
  if (root.session_id !== undefined) {
    result.session_id = root.session_id;
  }
  if (root.conversation_id !== undefined) {
    result.conversation_id = root.conversation_id;
  }

  // GitHub Copilot /responses (and OpenAI) reject a body that has neither a
  // non-empty `input` nor previous_response_id / prompt / conversation:
  //   400 One of "input" or "previous_response_id" or 'prompt' or 'conversation'
  //       must be provided.
  // System-only turns, empty messages, and orphan-filtered tool results can all
  // leave input:[] here. Inject a placeholder user item unless a continuity
  // field already satisfies the validator (mirrors the reverse direction in
  // openai-responses.ts — 9router#419).
  if (Array.isArray(result.input) && result.input.length === 0) {
    const hasContinuity =
      (typeof result.previous_response_id === "string" && result.previous_response_id.length > 0) ||
      (typeof result.conversation_id === "string" && result.conversation_id.length > 0) ||
      (typeof result.prompt === "string" && result.prompt.length > 0);
    if (!hasContinuity) {
      result.input = [
        {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "..." }],
        },
      ];
    }
  }
  if (root.service_tier !== undefined) result.service_tier = root.service_tier;
  if (root.temperature !== undefined) result.temperature = root.temperature;
  // Translate max_tokens / max_completion_tokens → max_output_tokens for Responses API.
  // The Responses API does not accept max_tokens or max_completion_tokens; it requires
  // max_output_tokens. max_completion_tokens takes priority as the newer Chat Completions field.
  if (root.max_completion_tokens !== undefined) {
    result.max_output_tokens = root.max_completion_tokens;
  } else if (root.max_tokens !== undefined) {
    result.max_output_tokens = root.max_tokens;
  }
  if (root.top_p !== undefined) result.top_p = root.top_p;
  mapChatResponseFormatToResponsesText(root, result);
  // GPT-5 verbosity: Chat Completions `verbosity` → Responses `text.verbosity`.
  const chatVerbosity = normalizeVerbosity(root.verbosity);
  if (chatVerbosity) {
    result.text = { ...toRecord(result.text), verbosity: chatVerbosity };
  }
  let defaultedReasoningSummary = false;
  if (root.reasoning !== undefined) {
    result.reasoning = root.reasoning;
  } else if (root.reasoning_effort !== undefined) {
    const effort = normalizeResponsesReasoningEffort(root.reasoning_effort, model ?? root.model);
    if (effort && effort !== "none") {
      // Effort-only chat request: default a reasoning summary so the upstream
      // streams thinking back (see the constant's note above).
      result.reasoning = { effort, summary: DEFAULT_RESPONSES_REASONING_SUMMARY };
      defaultedReasoningSummary = true;
    } else if (effort) {
      result.reasoning = { effort };
    }
  }

  // Propagate Responses-API-only fields when a chat client sent them.
  // Without this, e.g. `include: ["reasoning.encrypted_content"]` is lost on
  // the way upstream and Codex returns an empty reasoning summary, so clients
  // (OpenCode, Cursor, etc.) see no thinking stream.
  if (Array.isArray(root.include) && root.include.length > 0) {
    result.include = root.include;
  }
  // When we defaulted a reasoning summary above, also request the encrypted
  // reasoning content so the summary actually streams back to the chat client.
  if (defaultedReasoningSummary) {
    const include = Array.isArray(result.include) ? (result.include as unknown[]) : [];
    if (!include.includes(RESPONSES_REASONING_ENCRYPTED_CONTENT_INCLUDE)) {
      result.include = [...include, RESPONSES_REASONING_ENCRYPTED_CONTENT_INCLUDE];
    }
  }
  if (storeEnabled) {
    if (root[RESPONSES_STORE_MARKER] !== undefined) {
      result.store = root[RESPONSES_STORE_MARKER];
    } else if (root.store !== undefined) {
      result.store = root.store;
    }
  }

  return result;
}
