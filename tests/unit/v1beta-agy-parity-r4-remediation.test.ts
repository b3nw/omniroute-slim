// /v1beta (agy / @google/genai) parity — Round 4 review remediation regressions:
//   - R4-P2-1: internal media / replay metadata (`mime_type`, `mimeType`, thought
//     signatures, `_omniroute*`) never reaches a non-Gemini egress — OpenAI Chat,
//     Anthropic Claude, OpenAI Responses, Cursor and Kiro — for every content block
//     type and every message role, while Gemini / Antigravity / gemini-cli egress
//     still round-trips `inlineData` / `fileData` with the caller's exact MIME;
//     `inlineData` `image/*` is matched case-insensitively;
//   - R4-P2-2: the buffered OpenAI SSE decoder accumulates every choice by its
//     `index` (`:generateContent` with `candidateCount > 1` forwards `n`), so
//     interleaved or multi-choice-per-event streams keep each choice intact.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-v1beta-agy-r4-"));

const { convertGeminiToInternal } =
  await import("../../src/app/api/v1beta/models/[...path]/convertGeminiToInternal.ts");
const { translateChatRequestToGeminiCli } =
  await import("../../open-sse/translator/request/geminiCli.ts");
const { translateRequest } = await import("../../open-sse/translator/index.ts");
const { FORMATS } = await import("../../open-sse/translator/formats.ts");
const { filterToOpenAIFormat } = await import("../../open-sse/translator/helpers/openaiHelper.ts");
const { parseSSEToOpenAIResponse } = await import("../../open-sse/handlers/sseParser.ts");
const { appendNonStreamingSseTerminalSignal, parseNonStreamingSSEPayload } =
  await import("../../open-sse/handlers/chatCore/nonStreamingSse.ts");
const { parseNonStreamingResponseBody } =
  await import("../../open-sse/handlers/chatCore/nonStreamingResponseParse.ts");
const { sanitizeOpenAIResponse } = await import("../../open-sse/handlers/responseSanitizer.ts");
const { convertOpenAIResponseToGemini } =
  await import("../../open-sse/translator/response/openai-to-gemini-sse.ts");

// Loosely-typed view of translated payloads for deep assertions.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>;

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

const LEAKED_KEYS = new Set([
  "mime_type",
  "mimeType",
  "thoughtSignature",
  "thought_signature",
  "reasoning_signature",
]);

/** Recursively collect every leaked internal key path in `payload`. */
function findLeakedInternalKeys(payload: unknown, at = "$", found: string[] = []): string[] {
  if (Array.isArray(payload)) {
    payload.forEach((item, i) => findLeakedInternalKeys(item, `${at}[${i}]`, found));
  } else if (payload && typeof payload === "object") {
    for (const [key, value] of Object.entries(payload)) {
      if (LEAKED_KEYS.has(key) || key.startsWith("_omniroute")) found.push(`${at}.${key}`);
      findLeakedInternalKeys(value, `${at}.${key}`, found);
    }
  }
  return found;
}

function assertNoLeakedInternalKeys(payload: unknown, label: string): void {
  assert.deepEqual(findLeakedInternalKeys(payload), [], `${label}: leaked internal keys`);
}

/** Every nested object in `payload` matching `predicate` (depth-first). */
function collect(payload: unknown, predicate: (node: Json) => boolean, out: Json[] = []): Json[] {
  if (Array.isArray(payload)) payload.forEach((item) => collect(item, predicate, out));
  else if (payload && typeof payload === "object") {
    if (predicate(payload as Json)) out.push(payload as Json);
    for (const value of Object.values(payload)) collect(value, predicate, out);
  }
  return out;
}

type MediaVariant = {
  name: string;
  part: Json;
  mime: string;
  /** Gemini egress part key for the round-trip check. */
  geminiKey: "inlineData" | "fileData";
};

const DATA = "QUJDRA==";

/** The 11 media ingress variants the /v1beta route must carry to every egress. */
const MEDIA_VARIANTS: MediaVariant[] = [
  { name: "inline image/png", mime: "image/png", geminiKey: "inlineData" },
  { name: "inline IMAGE/PNG", mime: "IMAGE/PNG", geminiKey: "inlineData" },
  { name: "inline application/pdf", mime: "application/pdf", geminiKey: "inlineData" },
  { name: "inline audio/wav", mime: "audio/wav", geminiKey: "inlineData" },
  { name: "inline video/mp4", mime: "video/mp4", geminiKey: "inlineData" },
  { name: "inline audio/ogg", mime: "audio/ogg", geminiKey: "inlineData" },
].map((v) => ({ ...v, part: { inlineData: { mimeType: v.mime, data: DATA } } }) as MediaVariant);

const FILE_VARIANTS: Array<[string, string, string]> = [
  ["fileData https image/png", "image/png", "https://example.com/photo.png"],
  ["fileData http IMAGE/JPEG", "IMAGE/JPEG", "http://example.com/pic.jpg"],
  ["fileData https application/pdf", "application/pdf", "https://example.com/doc.pdf"],
  ["fileData gs:// image/png", "image/png", "gs://bucket/img.png"],
  ["fileData files/ application/pdf", "application/pdf", "files/abc123"],
];
for (const [name, mime, uri] of FILE_VARIANTS) {
  MEDIA_VARIANTS.push({
    name,
    mime,
    geminiKey: "fileData",
    part: { fileData: { mimeType: mime, fileUri: uri } },
  });
}

const fileUriOf = (v: MediaVariant): string => v.part.fileData?.fileUri ?? "";
const isHttp = (v: MediaVariant) => /^https?:\/\//i.test(fileUriOf(v));
const isImage = (v: MediaVariant) => /^image\//i.test(v.mime);
/** Text a non-Gemini egress emits for an internal `file_url` block (R8-P2-1). */
const fileFallbackOf = (v: MediaVariant): string => `[Attached file (${v.mime}): ${fileUriOf(v)}]`;
/** Inline WAV becomes an OpenAI `input_audio` block (R5-P2-2); other audio stays a file. */
const isInputAudio = (v: MediaVariant) => v.geminiKey === "inlineData" && v.mime === "audio/wav";
const INPUT_AUDIO_BLOCK = { type: "input_audio", input_audio: { data: DATA, format: "wav" } };
/** Readable text an assistant media block degrades to on OpenAI Chat / Responses (R13). */
function assistantFallbackOf(v: MediaVariant): string {
  if (v.geminiKey === "fileData") {
    return isHttp(v) && isImage(v) ? `[Attached image: ${fileUriOf(v)}]` : fileFallbackOf(v);
  }
  if (isImage(v)) return `[Attached image (${v.mime})]`;
  return isInputAudio(v) ? `[Attached audio (${v.mime})]` : `[Attached file (${v.mime})]`;
}

/**
 * A Gemini body carrying `part` on a user turn AND on a model turn that also holds
 * a signed functionCall, plus every generationConfig/toolConfig field that records
 * an `_omnirouteGemini*` hint.
 */
function richGeminiBody(part: Json): Json {
  return {
    contents: [
      { role: "user", parts: [{ text: "look" }, structuredClone(part)] },
      {
        role: "model",
        parts: [
          { text: "thinking", thought: true, thoughtSignature: "SIG_THOUGHT" },
          { text: "here", thoughtSignature: "SIG_TEXT" },
          structuredClone(part),
          { functionCall: { name: "lookup", args: { q: 1 } }, thoughtSignature: "SIG_CALL" },
        ],
      },
      { role: "user", parts: [{ functionResponse: { name: "lookup", response: { ok: 1 } } }] },
      { role: "user", parts: [{ text: "and now?" }] },
    ],
    tools: [{ functionDeclarations: [{ name: "lookup", parameters: { type: "object" } }] }],
    generationConfig: {
      topK: 4,
      responseMimeType: "application/json",
      thinkingConfig: { thinkingBudget: 1024, includeThoughts: true },
    },
    toolConfig: { functionCallingConfig: { mode: "AUTO" } },
  };
}

function ingress(body: Json, model = "openai/gpt-4o"): Json {
  return convertGeminiToInternal(body as never, model, false) as Json;
}

function egress(target: string, model: string, body: Json): Json {
  return translateRequest(FORMATS.OPENAI, target, model, structuredClone(body), false, {
    projectId: "p",
  }) as Json;
}

/** The single media block convertGeminiToInternal emitted on the first user turn. */
function userMediaBlock(body: Json): Json {
  const content = body.messages[0].content as Json[];
  return content.find((block) => block.type !== "text") as Json;
}

// ---------------------------------------------------------------------------
// R4-P2-1: ingress shape (case-insensitive inline image/*)
// ---------------------------------------------------------------------------

test("R4-P2-1: inlineData image/* is matched case-insensitively and keeps the exact MIME", () => {
  for (const mime of ["image/png", "IMAGE/PNG", "Image/WebP"]) {
    const block = userMediaBlock(
      ingress(richGeminiBody({ inlineData: { mimeType: mime, data: DATA } }))
    );
    assert.deepEqual(block, {
      type: "image_url",
      image_url: { url: `data:${mime};base64,${DATA}` },
    });
  }
});

// ---------------------------------------------------------------------------
// R4-P2-1: OpenAI Chat Completions egress
// ---------------------------------------------------------------------------

for (const variant of MEDIA_VARIANTS) {
  test(`R4-P2-1 OpenAI Chat egress (${variant.name}): zero internal keys, exact block shape`, () => {
    const body = ingress(richGeminiBody(variant.part));
    const out = egress(FORMATS.OPENAI, "gpt-4o", body);
    assertNoLeakedInternalKeys(out, `openai/${variant.name}`);

    // MIME-only application/json adds a leading JSON-mode system message (R7-P2-1).
    const user = (out.messages as Json[]).find((m) => m.role === "user") as Json;
    const block = (user.content as Json[]).find((b) => b.type !== "text") as Json;
    if (variant.geminiKey === "inlineData") {
      const url = `data:${variant.mime};base64,${DATA}`;
      if (isImage(variant)) {
        assert.deepEqual(block, { type: "image_url", image_url: { url } });
      } else if (isInputAudio(variant)) {
        assert.deepEqual(block, INPUT_AUDIO_BLOCK);
      } else {
        assert.deepEqual(block, { type: "file", file: { file_data: url } });
      }
    } else if (isHttp(variant) && isImage(variant)) {
      assert.deepEqual(block, { type: "image_url", image_url: { url: fileUriOf(variant) } });
    } else {
      // OpenAI Chat has no `file_url` content type: the reference becomes text (R8-P2-1).
      assert.equal(block, undefined);
      assert.deepEqual((user.content as Json[]).at(-1), {
        type: "text",
        text: fileFallbackOf(variant),
      });
    }

    // OpenAI Chat assistant turns carry only text / refusal (R13-P2-1): the tool-call
    // turn keeps its media as a readable reference, never a media block or base64.
    const assistant = (out.messages as Json[]).find((m) => m.role === "assistant" && m.tool_calls);
    assert.ok(assistant, "assistant tool-call turn survives");
    assert.deepEqual(
      (assistant.content as Json[]).filter((b) => b.type !== "text"),
      [],
      "assistant carries only text"
    );
    assert.ok(
      (assistant.content as Json[]).some((b) => b.text === assistantFallbackOf(variant)),
      "assistant media keeps a readable reference"
    );
    assert.equal(JSON.stringify(assistant).includes(DATA), false, "no base64 dump");
  });
}

test("R4-P2-1 filterToOpenAIFormat strips metadata from every block type without mutating input", () => {
  const blocks: Json[] = [
    { type: "text", text: "hi", thoughtSignature: "S0" },
    {
      type: "file",
      file: { file_data: "data:application/pdf;base64,AA" },
      mime_type: "application/pdf",
    },
    {
      type: "document",
      document: { url: "https://example.com/a.pdf" },
      mimeType: "application/pdf",
    },
    { type: "file_url", file_url: { url: "gs://b/x.png" }, mime_type: "image/png" },
    {
      type: "image_url",
      image_url: { url: "https://e/x.png", detail: "high" },
      mime_type: "image/png",
    },
    { type: "input_audio", input_audio: { data: "AA", format: "wav" }, mime_type: "audio/wav" },
    { type: "audio_url", audio_url: { url: "https://e/a.wav" }, _omnirouteGeminiPart: true },
  ];
  const assistantBlocks: Json[] = [
    { type: "text", text: "calling", thought_signature: "S1" },
    { type: "file", file: { file_data: "data:video/mp4;base64,AA" }, mime_type: "video/mp4" },
    { type: "image_url", image_url: { url: "https://e/y.png" }, mimeType: "image/png" },
    { type: "file_url", file_url: { url: "files/abc123" }, mime_type: "application/pdf" },
  ];
  const userMsg = { role: "user", content: blocks };
  const assistantMsg = {
    role: "assistant",
    content: assistantBlocks,
    reasoning_signature: "S2",
    tool_calls: [
      {
        id: "call_1",
        type: "function",
        function: { name: "lookup", arguments: "{}" },
        thoughtSignature: "S3",
      },
    ],
  };
  const body: Json = {
    model: "gpt-4o",
    messages: [userMsg, assistantMsg, { role: "tool", tool_call_id: "call_1", content: "ok" }],
    _omnirouteGeminiThinkingConfig: { thinkingBudget: 1 },
    _omnirouteGeminiGenerationConfig: { topK: 1 },
    _omnirouteGeminiResponseFormat: { responseMimeType: "application/json" },
    _omnirouteGeminiToolConfig: { functionCallingConfig: { mode: "AUTO" } },
  };
  const snapshot = structuredClone({ blocks, assistantBlocks, assistantMsg });

  const out = filterToOpenAIFormat(body) as Json;
  assertNoLeakedInternalKeys(out, "filterToOpenAIFormat");

  // Zero mutation: the caller's blocks/messages still carry their metadata.
  assert.deepEqual(blocks, snapshot.blocks);
  assert.deepEqual(assistantBlocks, snapshot.assistantBlocks);
  assert.deepEqual(assistantMsg, snapshot.assistantMsg);

  // Detail inside image_url survives; user `document` / `audio_url` URLs (no Chat type)
  // and every assistant media block become readable text (R13-P2-1).
  assert.deepEqual(out.messages[0].content, [
    { type: "text", text: "hi" },
    { type: "file", file: { file_data: "data:application/pdf;base64,AA" } },
    { type: "text", text: "[Attached file (application/pdf): https://example.com/a.pdf]" },
    { type: "text", text: "[Attached file (image/png): gs://b/x.png]" },
    { type: "image_url", image_url: { url: "https://e/x.png", detail: "high" } },
    { type: "input_audio", input_audio: { data: "AA", format: "wav" } },
    { type: "text", text: "[Attached audio: https://e/a.wav]" },
  ]);
  assert.deepEqual(out.messages[1].content, [
    { type: "text", text: "calling" },
    { type: "text", text: "[Attached file (video/mp4)]" },
    { type: "text", text: "[Attached image: https://e/y.png]" },
    { type: "text", text: "[Attached file (application/pdf): files/abc123]" },
  ]);
});

test("R4-P2-1 filterToOpenAIFormat keeps block references when nothing needs stripping", () => {
  const text = { type: "text", text: "plain" };
  const assistantContent = [text, { type: "text", text: "more" }];
  const image = { type: "image_url", image_url: { url: "https://e/x.png" } };
  const userContent = [{ type: "text", text: "look" }, image];
  const body: Json = {
    messages: [
      { role: "user", content: userContent },
      {
        role: "assistant",
        content: assistantContent,
        tool_calls: [{ id: "c", type: "function", function: { name: "f", arguments: "{}" } }],
      },
    ],
  };
  const out = filterToOpenAIFormat(body) as Json;
  assert.equal(out.messages[0].content, userContent, "clean user content array reused");
  assert.equal(out.messages[0].content[1], image, "clean user image_url block reused");
  assert.equal(out.messages[1].content, assistantContent, "assistant content array reused");
  assert.equal(out.messages[1].content[0], text);
});

test("R4-P2-1 filterToOpenAIFormat still honors cache_control / video_url / reasoning_content options", () => {
  const make = (): Json => ({
    messages: [
      {
        role: "user",
        content: [
          {
            type: "text",
            text: "x",
            cache_control: { type: "ephemeral" },
            mime_type: "text/plain",
          },
          { type: "video_url", video_url: { url: "https://e/v.mp4" }, mime_type: "video/mp4" },
        ],
      },
      {
        role: "assistant",
        content: "c",
        reasoning_content: "r",
        tool_calls: [{ id: "c", type: "function", function: { name: "f", arguments: "{}" } }],
      },
      { role: "tool", tool_call_id: "c", content: "ok" },
    ],
  });
  const kept = filterToOpenAIFormat(make(), {
    preserveCacheControl: true,
    preserveVideoUrl: true,
    preserveReasoningContent: true,
  }) as Json;
  assertNoLeakedInternalKeys(kept, "preserve options");
  assert.deepEqual(kept.messages[0].content, [
    { type: "text", text: "x", cache_control: { type: "ephemeral" } },
    { type: "video_url", video_url: { url: "https://e/v.mp4" } },
  ]);
  assert.equal(kept.messages[1].reasoning_content, "r");

  const stripped = filterToOpenAIFormat(make()) as Json;
  assert.deepEqual(stripped.messages[0].content, [{ type: "text", text: "x" }]);
  assert.equal(stripped.messages[1].reasoning_content, undefined);
});

// ---------------------------------------------------------------------------
// R4-P2-1: Anthropic Claude egress
// ---------------------------------------------------------------------------

for (const variant of MEDIA_VARIANTS) {
  test(`R4-P2-1 Claude egress (${variant.name}): zero internal keys, lowercase media_type`, () => {
    const out = egress(FORMATS.CLAUDE, "claude-sonnet-4-5", ingress(richGeminiBody(variant.part)));
    assertNoLeakedInternalKeys(out, `claude/${variant.name}`);
    const userContent = out.messages[0].content as Json[];
    const media = userContent.filter((b) => b.type === "image" || b.type === "document");

    if (variant.geminiKey === "inlineData" && isImage(variant)) {
      assert.deepEqual(media, [
        { type: "image", source: { type: "base64", media_type: "image/png", data: DATA } },
      ]);
    } else if (variant.geminiKey === "inlineData" && variant.mime === "application/pdf") {
      assert.deepEqual(media, [
        { type: "document", source: { type: "base64", media_type: "application/pdf", data: DATA } },
      ]);
    } else if (isHttp(variant) && isImage(variant)) {
      assert.deepEqual(media, [
        { type: "image", source: { type: "url", url: fileUriOf(variant) } },
      ]);
    }
    for (const node of collect(out, (n) => typeof n.media_type === "string")) {
      assert.equal(
        node.media_type,
        node.media_type.toLowerCase(),
        "Anthropic wants lowercase MIME"
      );
    }
  });
}

test("R4-P2-1 Claude egress lowercases an uppercase PDF data URI on file blocks", () => {
  const out = egress(FORMATS.CLAUDE, "claude-sonnet-4-5", {
    model: "x",
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: "doc" },
          {
            type: "file",
            file: { file_data: "data:APPLICATION/PDF;base64,AA", filename: "a.pdf" },
          },
          { type: "file", file: { file_data: "data:Image/JPEG;base64,BB" } },
        ],
      },
    ],
  });
  const media = (out.messages[0].content as Json[]).filter((b) => b.type !== "text");
  assert.deepEqual(media, [
    {
      type: "document",
      source: { type: "base64", media_type: "application/pdf", data: "AA" },
      title: "a.pdf",
    },
    { type: "image", source: { type: "base64", media_type: "image/jpeg", data: "BB" } },
  ]);
});

// ---------------------------------------------------------------------------
// R4-P2-1: OpenAI Responses egress
// ---------------------------------------------------------------------------

for (const variant of MEDIA_VARIANTS) {
  test(`R4-P2-1 Responses egress (${variant.name}): zero internal keys, input_* blocks`, () => {
    const out = egress(FORMATS.OPENAI_RESPONSES, "gpt-4o", ingress(richGeminiBody(variant.part)));
    assertNoLeakedInternalKeys(out, `responses/${variant.name}`);
    const userItem = (out.input as Json[]).find((i) => i.type === "message" && i.role === "user");
    const block = (userItem?.content as Json[]).find((b) => b.type !== "input_text") as Json;

    if (variant.geminiKey === "inlineData") {
      const url = `data:${variant.mime};base64,${DATA}`;
      if (isImage(variant)) assert.deepEqual(block, { type: "input_image", image_url: url });
      else if (isInputAudio(variant)) {
        // Responses has no audio input part: readable input_text, no base64 (R13-P2-2).
        assert.equal(block, undefined);
        assert.deepEqual((userItem?.content as Json[]).at(-1), {
          type: "input_text",
          text: `[Attached audio (${variant.mime})]`,
        });
      } else assert.deepEqual(block, { type: "input_file", file_data: url });
    } else if (isHttp(variant) && isImage(variant)) {
      assert.deepEqual(block, { type: "input_image", image_url: fileUriOf(variant) });
    } else if (isHttp(variant)) {
      assert.deepEqual(block, { type: "input_file", file_url: fileUriOf(variant) });
    } else {
      // Non-fetchable URIs (gs://, files/) keep their reference as text (R8-P2-1).
      assert.equal(block, undefined);
      assert.deepEqual((userItem?.content as Json[]).at(-1), {
        type: "input_text",
        text: fileFallbackOf(variant),
      });
    }
  });
}

test("R4-P2-1 Responses egress maps assistant and tool media to valid parts, zero metadata", () => {
  const out = egress(FORMATS.OPENAI_RESPONSES, "gpt-4o", {
    model: "x",
    messages: [
      { role: "user", content: "go" },
      {
        role: "assistant",
        content: [
          { type: "text", text: "see" },
          {
            type: "file",
            file: { file_data: "data:application/pdf;base64,AA" },
            mime_type: "application/pdf",
          },
        ],
        tool_calls: [
          {
            id: "call_1",
            type: "function",
            function: { name: "lookup", arguments: "{}" },
            thoughtSignature: "S",
          },
        ],
        reasoning_signature: "S",
      },
      {
        role: "tool",
        tool_call_id: "call_1",
        content: [
          { type: "text", text: "r" },
          { type: "image_url", image_url: { url: "https://e/x.png" }, mimeType: "image/png" },
        ],
      },
    ],
    _omnirouteGeminiToolConfig: { functionCallingConfig: { mode: "AUTO" } },
  });
  assertNoLeakedInternalKeys(out, "responses/assistant+tool");
  // Assistant items carry only output_text / refusal; tool outputs only input_* (R13).
  const assistant = (out.input as Json[]).find((i) => i.role === "assistant");
  assert.deepEqual(assistant?.content[1], {
    type: "output_text",
    text: "[Attached file (application/pdf)]",
  });
  const toolOutput = (out.input as Json[]).find((i) => i.type === "function_call_output");
  assert.deepEqual(toolOutput?.output[1], { type: "input_image", image_url: "https://e/x.png" });
});

// ---------------------------------------------------------------------------
// R4-P2-1: Cursor & Kiro egress
// ---------------------------------------------------------------------------

for (const variant of MEDIA_VARIANTS.filter((_, i) => [0, 1, 2, 3, 5, 6, 8].includes(i))) {
  test(`R4-P2-1 Cursor & Kiro egress (${variant.name}): zero internal keys`, () => {
    const body = ingress(richGeminiBody(variant.part));
    assertNoLeakedInternalKeys(egress(FORMATS.CURSOR, "gpt-4o", body), `cursor/${variant.name}`);
    const kiro = egress(FORMATS.KIRO, "claude-sonnet-4-5", body);
    assertNoLeakedInternalKeys(kiro, `kiro/${variant.name}`);
    for (const image of collect(kiro, (n) => typeof n.format === "string" && !!n.source?.bytes)) {
      assert.equal(image.format, image.format.toLowerCase(), "Kiro image format is lowercase");
    }
  });
}

test("R4-P2-1 Kiro egress maps an uppercase IMAGE/PNG data URI to format png", () => {
  const kiro = egress(FORMATS.KIRO, "claude-sonnet-4-5", {
    model: "x",
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: "pic" },
          { type: "image_url", image_url: { url: `data:IMAGE/PNG;base64,${DATA}` } },
        ],
      },
    ],
  });
  const images = collect(kiro, (n) => typeof n.format === "string" && !!n.source?.bytes);
  assert.deepEqual(images, [{ format: "png", source: { bytes: DATA } }]);
});

// ---------------------------------------------------------------------------
// R4-P2-1: Gemini / Antigravity / gemini-cli round-trip keeps exact MIME
// ---------------------------------------------------------------------------

function geminiMedia(contents: Json[]): Json[] {
  const firstUser = contents.find((c) => c.role === "user");
  return (firstUser?.parts as Json[]).filter((p) => p.inlineData || p.fileData);
}

for (const variant of MEDIA_VARIANTS) {
  test(`R4-P2-1 Gemini-family round-trip (${variant.name}): exact ${variant.geminiKey} MIME`, () => {
    const body = ingress({ contents: [{ role: "user", parts: [{ text: "look" }, variant.part] }] });
    const expected =
      variant.geminiKey === "inlineData"
        ? { inlineData: { mimeType: variant.mime, data: DATA } }
        : { fileData: { mimeType: variant.mime, fileUri: fileUriOf(variant) } };
    const gemini = egress(FORMATS.GEMINI, "gemini-2.5-pro", body);
    const antigravity = egress(FORMATS.ANTIGRAVITY, "gemini-3-pro-preview", body);
    const cli = translateChatRequestToGeminiCli({
      ...structuredClone(body),
      model: "gemini-3-pro-preview",
    }).body as Json;
    for (const [label, contents] of [
      ["gemini", gemini.contents],
      ["antigravity", antigravity.request.contents],
      ["gemini-cli", cli.request.contents],
    ] as Array<[string, Json[]]>) {
      assert.deepEqual(geminiMedia(contents), [expected], `${label}/${variant.name}`);
    }
  });
}

// ---------------------------------------------------------------------------
// R4-P2-2: buffered OpenAI SSE → per-choice-index accumulation
// ---------------------------------------------------------------------------

const sse = (events: Json[]): string =>
  `${events.map((e) => `data: ${JSON.stringify(e)}`).join("\n\n")}\n\ndata: [DONE]\n\n`;

const head = {
  id: "chatcmpl-mc",
  object: "chat.completion.chunk",
  created: 1700000000,
  model: "gpt-4o",
};
const ev = (choices: Json[], extra: Json = {}): Json => ({ ...head, choices, ...extra });
const tc = (index: number, fields: Json): Json => ({ index, ...fields });

/** Interleaved stream: choice 0 finishes (stop) before choice 1 does. */
function interleavedEvents(choice0ToolCall: boolean): Json[] {
  const events: Json[] = [
    ev([{ index: 0, delta: { role: "assistant", reasoning_content: "thought A" } }]),
    ev([{ index: 1, delta: { role: "assistant", reasoning: "thought B" } }]),
    ev([{ index: 0, delta: { content: "Alpha " } }]),
    ev([{ index: 1, delta: { content: "Beta" } }]),
    ev([
      {
        index: 1,
        delta: {
          tool_calls: [
            tc(0, {
              id: "call_b0",
              type: "function",
              function: { name: "lookup", arguments: '{"q":' },
            }),
          ],
        },
      },
    ]),
  ];
  if (choice0ToolCall) {
    events.push(
      ev([
        {
          index: 0,
          delta: {
            tool_calls: [
              tc(0, {
                id: "call_a0",
                type: "function",
                function: { name: "search", arguments: '{"k":' },
              }),
            ],
          },
        },
      ]),
      ev([{ index: 0, delta: { tool_calls: [tc(0, { function: { arguments: "1}" } })] } }])
    );
  }
  events.push(
    ev([{ index: 0, delta: { content: "one" }, finish_reason: "stop" }]),
    ev([{ index: 1, delta: { tool_calls: [tc(0, { function: { arguments: '"docs"}' } })] } }]),
    ev([{ index: 1, delta: {}, finish_reason: "stop" }]),
    ev([], { usage: { prompt_tokens: 7, completion_tokens: 9, total_tokens: 16 } })
  );
  return events;
}

test("R4-P2-2: interleaved choices accumulate independently (choice 0 without tool calls)", () => {
  const parsed = parseSSEToOpenAIResponse(sse(interleavedEvents(false)), "fallback") as Json;
  assert.deepEqual(
    parsed.choices.map((c: Json) => c.index),
    [0, 1]
  );
  assert.deepEqual(parsed.choices[0], {
    index: 0,
    message: { role: "assistant", content: "Alpha one", reasoning_content: "thought A" },
    finish_reason: "stop",
  });
  assert.deepEqual(parsed.choices[1], {
    index: 1,
    message: {
      role: "assistant",
      content: "Beta",
      reasoning_content: "thought B",
      tool_calls: [
        {
          id: "call_b0",
          index: 0,
          type: "function",
          function: { name: "lookup", arguments: '{"q":"docs"}' },
        },
      ],
    },
    finish_reason: "tool_calls",
  });
  assert.deepEqual(parsed.usage, { prompt_tokens: 7, completion_tokens: 9, total_tokens: 16 });
  assert.equal(parsed.id, "chatcmpl-mc");
  assert.equal(parsed.model, "gpt-4o");
});

test("R4-P2-2: overlapping tool-call index 0 on both choices never collides", () => {
  const parsed = parseSSEToOpenAIResponse(sse(interleavedEvents(true)), "fallback") as Json;
  assert.equal(parsed.choices.length, 2);
  const [c0, c1] = parsed.choices;
  assert.deepEqual(c0.message.tool_calls, [
    {
      id: "call_a0",
      index: 0,
      type: "function",
      function: { name: "search", arguments: '{"k":1}' },
    },
  ]);
  assert.deepEqual(c1.message.tool_calls, [
    {
      id: "call_b0",
      index: 0,
      type: "function",
      function: { name: "lookup", arguments: '{"q":"docs"}' },
    },
  ]);
  assert.equal(c0.message.content, "Alpha one");
  assert.equal(c1.message.content, "Beta");
  assert.equal(c0.finish_reason, "tool_calls");
  assert.equal(c1.finish_reason, "tool_calls");
});

test("R4-P2-2: terminal detection ignores a mid-stream choice finish_reason and waits for [DONE]", () => {
  const state = { currentEvent: "", pendingLine: "" };
  for (const event of interleavedEvents(true)) {
    assert.equal(
      appendNonStreamingSseTerminalSignal(state, `data: ${JSON.stringify(event)}\n\n`),
      false,
      `not terminal: ${JSON.stringify(event).slice(0, 80)}`
    );
  }
  assert.equal(appendNonStreamingSseTerminalSignal(state, "data: [DONE]\n\n"), true);
});

test("R4-P2-2: multi-choice-per-event frames (out of order) survive via parseNonStreamingSSEPayload", () => {
  const raw = sse([
    ev([
      { index: 1, delta: { role: "assistant", content: "second" } },
      { index: 0, delta: { role: "assistant", content: "first" } },
    ]),
    ev([
      { index: 1, delta: { content: " B" }, finish_reason: "length" },
      { index: 0, delta: { content: " A" }, finish_reason: "stop" },
    ]),
  ]);
  const result = parseNonStreamingSSEPayload(raw, FORMATS.OPENAI, "gpt-4o");
  assert.equal(result?.format, FORMATS.OPENAI);
  const choices = (result?.body as Json).choices as Json[];
  assert.deepEqual(choices, [
    { index: 0, message: { role: "assistant", content: "first A" }, finish_reason: "stop" },
    { index: 1, message: { role: "assistant", content: "second B" }, finish_reason: "length" },
  ]);
});

test("R4-P2-2: :generateContent candidateCount=2 round-trips through buffered SSE to 2 candidates", async () => {
  const internal = ingress(
    {
      contents: [{ role: "user", parts: [{ text: "two takes" }] }],
      generationConfig: { candidateCount: 2 },
    },
    "openai/gpt-4o"
  );
  assert.equal(internal.n, 2);

  const body = sse([
    ev([{ index: 0, delta: { role: "assistant", reasoning_content: "plan A" } }]),
    ev([{ index: 1, delta: { role: "assistant", reasoning_content: "plan B" } }]),
    ev([{ index: 0, delta: { content: "Take one" }, finish_reason: "stop" }]),
    ev([{ index: 1, delta: { content: "Take two" } }]),
    ev([{ index: 1, delta: {}, finish_reason: "length" }]),
    ev([], { usage: { prompt_tokens: 3, completion_tokens: 5, total_tokens: 8 } }),
  ]);
  const parsed = await parseNonStreamingResponseBody({
    providerResponse: new Response(body, { headers: { "content-type": "text/event-stream" } }),
    upstreamStream: true,
    providerHeaders: {},
    finalBody: internal,
    targetFormat: FORMATS.OPENAI,
    model: "gpt-4o",
  });
  assert.equal(parsed.kind, "ok");
  const sanitized = sanitizeOpenAIResponse((parsed as Json).responseBody);
  assert.equal((sanitized.choices as Json[]).length, 2);

  const gemini = (await (
    await convertOpenAIResponseToGemini(new Response(JSON.stringify(sanitized)), "gpt-4o", {
      includeThoughts: true,
    })
  ).json()) as Json;
  assert.equal(gemini.candidates.length, 2);
  const [c0, c1] = gemini.candidates;
  assert.equal(c0.index, 0);
  assert.equal(c1.index, 1);
  assert.deepEqual(
    c0.content.parts.map((p: Json) => [p.thought === true, p.text]),
    [
      [true, "plan A"],
      [false, "Take one"],
    ]
  );
  assert.deepEqual(
    c1.content.parts.map((p: Json) => [p.thought === true, p.text]),
    [
      [true, "plan B"],
      [false, "Take two"],
    ]
  );
  assert.equal(c0.finishReason, "STOP");
  assert.equal(c1.finishReason, "MAX_TOKENS");
  assert.deepEqual(gemini.usageMetadata, {
    promptTokenCount: 3,
    candidatesTokenCount: 5,
    totalTokenCount: 8,
  });
});

// ---------------------------------------------------------------------------
// R4-P2-2: single-choice backward compatibility
// ---------------------------------------------------------------------------

test("R4-P2-2 compat: single choice + trailing usage-only chunk keeps one choice and usage", () => {
  const parsed = parseSSEToOpenAIResponse(
    sse([
      ev([{ index: 0, delta: { role: "assistant", content: " hi " } }]),
      ev([{ index: 0, delta: {}, finish_reason: "stop" }]),
      ev([], { usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }),
    ]),
    "fallback"
  ) as Json;
  assert.deepEqual(parsed.choices, [
    { index: 0, message: { role: "assistant", content: "hi" }, finish_reason: "stop" },
  ]);
  assert.deepEqual(parsed.usage, { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 });
});

test("R4-P2-2 compat: empty-choices-only payload falls back to one empty assistant choice", () => {
  const parsed = parseSSEToOpenAIResponse(sse([ev([])]), "fallback") as Json;
  assert.deepEqual(parsed.choices, [
    { index: 0, message: { role: "assistant", content: "" }, finish_reason: "stop" },
  ]);
  assert.equal(parseSSEToOpenAIResponse("data: [DONE]\n\n", "fallback"), null);
  assert.equal(parseSSEToOpenAIResponse('data: {"type":"response.created"}\n\n', "f"), null);
});

test("R4-P2-2 compat: response metadata falls back to later chunks only when the first lacks it", () => {
  const parsed = parseSSEToOpenAIResponse(
    [
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "x" } }] })}`,
      `data: ${JSON.stringify({ id: "later", created: 42, model: "m2", choices: [] })}`,
    ].join("\n\n"),
    "fallback"
  ) as Json;
  assert.equal(parsed.id, "later");
  assert.equal(parsed.created, 42);
  assert.equal(parsed.model, "m2");
  assert.equal(parsed.object, "chat.completion");

  const numeric = parseSSEToOpenAIResponse(
    `data: ${JSON.stringify({ id: 0, choices: [{ index: 0, delta: { content: "y" } }] })}`,
    "fallback"
  ) as Json;
  assert.equal(numeric.id, "0");
  assert.equal(numeric.model, "fallback");
});
