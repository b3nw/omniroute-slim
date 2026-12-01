// Pure message/tool helpers for the OpenAI -> Kiro request translator.
// Extracted verbatim from openai-to-kiro.ts (no host imports), plus the tool / tool-history
// scoping (allowlist, tool_choice none, history schema synthesis).

import {
  describeMediaFallback,
  stripInternalContentBlockMetadata,
} from "../../helpers/internalContentMetadata.ts";
import {
  applyGeminiV1betaHintsForNonGemini,
  getGeminiAllowedToolNames,
  isToolChoiceNone,
  isToolsDisabledByGeminiPolicy,
} from "../../helpers/geminiV1betaHints.ts";
import {
  flattenToolHistory,
  TOOL_CALL_PREFIX,
  TOOL_RESULT_PREFIX,
} from "../../../utils/flattenToolHistory.ts";

type ChatMessage = Record<string, unknown>;
type ContentBlock = { type?: unknown; id?: unknown; name?: unknown; [key: string]: unknown };

const asMessage = (value: unknown): ChatMessage | null =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as ChatMessage) : null;

/** Function name of an OpenAI `tool_calls` entry (`{ function: { name } }` or `{ name }`). */
function toolCallName(call: unknown): string {
  const record = call as { function?: { name?: unknown }; name?: unknown } | null;
  const name = record?.function?.name || record?.name;
  return typeof name === "string" ? name : "";
}

/**
 * Kiro rejects history that references toolUses/toolResults without a tools schema in
 * userInputMessageContext. When there are no tools but history still has
 * assistant.tool_calls / tool_use turns, synthesize a minimal schema from the tool names
 * in history so Kiro accepts the request instead of returning `Improperly formed request`.
 */
export function synthesizeKiroHistoryTools(messages: unknown[]): Array<Record<string, unknown>> {
  const seen = new Set<string>();
  const synthesized: Array<Record<string, unknown>> = [];
  const pushName = (name: unknown) => {
    if (typeof name === "string" && name && !seen.has(name)) {
      seen.add(name);
      synthesized.push({
        type: "function",
        function: {
          name,
          description: `Tool: ${name}`,
          parameters: { type: "object", properties: {}, required: [] },
        },
      });
    }
  };
  for (const raw of messages) {
    const msg = asMessage(raw);
    if (msg?.role !== "assistant") continue;
    if (Array.isArray(msg.tool_calls)) {
      for (const tc of msg.tool_calls) pushName(toolCallName(tc));
    }
    // Anthropic-style assistant blocks: content:[{type:"tool_use", name, ...}]
    if (Array.isArray(msg.content)) {
      for (const block of msg.content as ContentBlock[]) {
        if (block?.type === "tool_use") pushName(block.name);
      }
    }
  }
  return synthesized;
}

const calledToolsText = (names: string[]) => `${TOOL_CALL_PREFIX}${names.join(", ")}]`;
const toolResultText = (content: unknown) =>
  `${TOOL_RESULT_PREFIX}${serializeToolResultContent(content)}]`;

function appendText(content: unknown, text: string): unknown {
  if (Array.isArray(content)) return [...content, { type: "text", text }];
  const base = typeof content === "string" ? content : "";
  return base ? `${base}\n${text}` : text;
}

const isExcludedToolUse = (block: unknown, allowed: Set<string>): boolean =>
  (block as ContentBlock)?.type === "tool_use" &&
  !allowed.has(String((block as ContentBlock).name));

const isExcludedToolResult = (block: unknown, excludedIds: Set<string>): boolean =>
  (block as ContentBlock)?.type === "tool_result" &&
  excludedIds.has(String((block as ContentBlock).tool_use_id));

/** Assistant turn with excluded tool_calls / tool_use blocks turned into text. */
function neutralizeAssistantTurn(
  msg: ChatMessage,
  allowed: Set<string>,
  excludedIds: Set<string>
): ChatMessage {
  let out = msg;
  if (Array.isArray(msg.tool_calls)) {
    const kept: unknown[] = [];
    const dropped: string[] = [];
    for (const call of msg.tool_calls) {
      const name = toolCallName(call);
      if (allowed.has(name)) {
        kept.push(call);
        continue;
      }
      dropped.push(name || "tool");
      const id = (call as { id?: unknown } | null)?.id;
      if (typeof id === "string") excludedIds.add(id);
    }
    if (dropped.length > 0) {
      out = { ...msg, content: appendText(msg.content, calledToolsText(dropped)) };
      if (kept.length > 0) out.tool_calls = kept;
      else delete out.tool_calls;
    }
  }
  const blocks = out.content;
  if (Array.isArray(blocks) && blocks.some((block) => isExcludedToolUse(block, allowed))) {
    out = {
      ...out,
      content: blocks.map((block: ContentBlock) => {
        if (!isExcludedToolUse(block, allowed)) return block;
        if (typeof block.id === "string") excludedIds.add(block.id);
        return { type: "text", text: calledToolsText([String(block.name || "tool")]) };
      }),
    };
  }
  return out;
}

/**
 * Partial /v1beta allowlist: keep calls / results of allowed tools structured and turn
 * every excluded historical call, plus its matching `tool` turn or `tool_result` block
 * (by tool_call_id / tool_use_id), into plain-text context. Kiro then never sees a
 * toolUse for a tool it was not given. Pure: changed turns are new objects.
 */
export function neutralizeExcludedToolHistory(
  messages: unknown[],
  allowedNames: Set<string>
): unknown[] {
  const excludedIds = new Set<string>();
  return messages.map((raw) => {
    const msg = asMessage(raw);
    if (!msg) return raw;
    if (msg.role === "assistant") return neutralizeAssistantTurn(msg, allowedNames, excludedIds);
    if (msg.role === "tool" && excludedIds.has(String(msg.tool_call_id))) {
      return { role: "user", content: toolResultText(msg.content) };
    }
    const blocks = msg.content;
    if (Array.isArray(blocks) && blocks.some((block) => isExcludedToolResult(block, excludedIds))) {
      return {
        ...msg,
        content: blocks.map((block: ContentBlock) =>
          isExcludedToolResult(block, excludedIds)
            ? { type: "text", text: toolResultText(block.content) }
            : block
        ),
      };
    }
    return msg;
  });
}

/**
 * /v1beta allowlist + format guidance for Kiro. Kiro drops `response_format`, so a
 * portable json_schema / json_object is inlined as guidance too. Non-mutating, and a
 * no-op when translateRequest() already applied it.
 */
export function applyKiroV1betaHints<T>(body: T): T {
  return applyGeminiV1betaHintsForNonGemini(body, { inlinePortableResponseFormat: true });
}

/**
 * The tools and messages Kiro may see. Kiro has no tool_choice, so:
 *   - an allowlist that removed every tool, or tool_choice none / Gemini mode NONE:
 *     no tools at all and the tool history flattened into text (no synthesized schema,
 *     no orphaned toolUses / toolResults);
 *   - a partial allowlist: only excluded historical calls / results become text;
 *   - otherwise the declared tools, or a schema synthesized from history when none.
 */
export function resolveKiroToolContext(body: Record<string, unknown>): {
  messages: unknown[];
  tools: unknown[];
} {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  if (isToolsDisabledByGeminiPolicy(body) || isToolChoiceNone(body)) {
    const flat = flattenToolHistory(messages as Parameters<typeof flattenToolHistory>[0]);
    return { messages: flat, tools: [] };
  }
  const tools = Array.isArray(body.tools) ? body.tools : [];
  let allowed = getGeminiAllowedToolNames(body);
  if (allowed && tools.length > 0) {
    // An allowlisted name that is not declared stays undeclared on Kiro too: flatten it.
    const declared = new Set(tools.map(toolCallName));
    allowed = new Set([...allowed].filter((name) => declared.has(name)));
  }
  const scoped = allowed ? neutralizeExcludedToolHistory(messages, allowed) : messages;
  return { messages: scoped, tools: tools.length > 0 ? tools : synthesizeKiroHistoryTools(scoped) };
}

// Media Kiro has no part for: readable text instead (never a base64 dump).
const KIRO_TEXT_MEDIA_TYPES = new Set([
  "input_audio",
  "audio_url",
  "audio",
  "file",
  "document",
  "input_file",
  "file_url",
  "video_url",
]);
// Images additionally degrade on assistant turns; user images become Kiro `images`.
const KIRO_IMAGE_TYPES = new Set(["image_url", "image", "input_image"]);

function kiroMediaText(block: Record<string, unknown>, includeImages: boolean): string | null {
  const type = String(block.type);
  if (!KIRO_TEXT_MEDIA_TYPES.has(type) && !(includeImages && KIRO_IMAGE_TYPES.has(type))) {
    return null;
  }
  return describeMediaFallback(block);
}

/**
 * Visible text of an OpenAI content array: text parts (`text`-typed, plus any part with
 * a `text` field unless `strictText`) and media Kiro cannot carry (audio, files, internal
 * /v1beta `file_url` references, plus images on `strictText` assistant turns) as readable
 * fallback text, so a media-only message is never dropped (Kiro has no such part).
 */
export function extractKiroTextParts(
  content: Array<Record<string, unknown>>,
  strictText = false
): string[] {
  const parts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const mediaText = kiroMediaText(block, strictText);
    if (mediaText !== null) parts.push(mediaText);
    else if (block.type === "text" || (!strictText && block.text)) {
      parts.push(typeof block.text === "string" ? block.text : "");
    }
  }
  return parts;
}

export function parseToolInput(value: unknown) {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value;
  }
  if (typeof value !== "string") {
    return {};
  }

  const trimmed = value.trim();
  if (!trimmed) {
    return {};
  }

  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/** Own data property even for `__proto__` (plain assignment would hit the setter). */
function setOwnProp(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

/**
 * Recursively sanitize JSON Schema for Kiro API.
 * Kiro returns 400 "Improperly formed request" if:
 * - `required` is an empty array []
 * - `additionalProperties` is present anywhere
 * User-chosen names (`properties`, `$defs`, ...) are kept verbatim, `__proto__` included.
 */
export function normalizeKiroToolSchema(schema: unknown): Record<string, unknown> {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) {
    return { type: "object", properties: {} };
  }

  const result: Record<string, unknown> = {};
  const src = schema as Record<string, unknown>;

  for (const [key, value] of Object.entries(src)) {
    // Skip empty required arrays — Kiro rejects them
    if (key === "required" && Array.isArray(value) && value.length === 0) {
      continue;
    }
    // Skip additionalProperties — Kiro doesn't support it
    if (key === "additionalProperties") {
      continue;
    }
    // Recursively process nested objects
    if (
      key === "properties" &&
      typeof value === "object" &&
      value !== null &&
      !Array.isArray(value)
    ) {
      const sanitizedProps: Record<string, unknown> = {};
      for (const [propName, propValue] of Object.entries(value as Record<string, unknown>)) {
        setOwnProp(sanitizedProps, propName, normalizeKiroToolSchema(propValue));
      }
      setOwnProp(result, key, sanitizedProps);
    } else if (typeof value === "object" && value !== null && !Array.isArray(value)) {
      setOwnProp(result, key, normalizeKiroToolSchema(value));
    } else if (Array.isArray(value)) {
      setOwnProp(
        result,
        key,
        value.map((item) =>
          typeof item === "object" && item !== null && !Array.isArray(item)
            ? normalizeKiroToolSchema(item)
            : item
        )
      );
    } else {
      setOwnProp(result, key, value);
    }
  }

  return result;
}

export function serializeToolResultContent(content: unknown): string {
  if (typeof content === "string") {
    return content || "(no output)";
  }
  if (!Array.isArray(content)) {
    if (content !== null && content !== undefined) {
      try {
        return JSON.stringify(content);
      } catch {
        return "(no output)";
      }
    }
    return "(no output)";
  }
  const parts: string[] = [];
  for (const block of content as Array<Record<string, unknown>>) {
    if (!block || typeof block !== "object") continue;
    if (block.type === "text" && typeof block.text === "string") {
      if (block.text) parts.push(block.text);
    } else if (block.type === "image" || block.type === "image_url") {
      const src = block.source as Record<string, unknown> | undefined;
      const mediaType = src?.media_type ?? block.media_type ?? "image";
      parts.push(`[image: ${mediaType}]`);
    } else {
      // Audio / files / file_url: a readable reference, never the JSON (base64) block.
      const mediaText = kiroMediaText(block, false);
      if (mediaText !== null) {
        parts.push(mediaText);
        continue;
      }
      try {
        const str = JSON.stringify(stripInternalContentBlockMetadata(block));
        if (str && str !== "{}") parts.push(str);
      } catch {
        // skip unserializable block
      }
    }
  }
  return parts.join("\n") || "(no output)";
}
