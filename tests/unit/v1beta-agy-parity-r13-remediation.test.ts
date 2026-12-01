// /v1beta (agy / @google/genai) parity — Round 13 review remediation regressions:
//   - R13-P2-1: native /v1beta ingress keeps model-turn media (inlineData image / PDF /
//     WAV, fileData) inside `assistant.content[]` for Gemini-family round-trips. Every
//     non-Gemini egress must honor its own per-role wire schema: OpenAI Chat assistant
//     turns (with AND without tool_calls) carry only `text` / `refusal`, user turns only
//     `text` / `image_url` / `input_audio` / `file`, and system / developer / tool turns
//     only text; every other media block degrades to concise readable text (never a
//     base64 dump). OpenAI Responses assistant items carry only `output_text` / `refusal`.
//   - R13-P2-2: OpenAI Responses user and tool (`function_call_output.output[]`) parts
//     are only `input_text` / `input_image` / `input_file`: inline WAV / MP3
//     `input_audio` and `audio_url` become `input_text`, tool `image_url` / `file`
//     become `input_image` / `input_file`.
//   Claude, Cursor and Kiro close the same (role × media) matrix, and Gemini /
//   Antigravity / gemini-cli keep round-tripping signed media verbatim.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-v1beta-agy-r13-"));

const { convertGeminiToInternal } =
  await import("../../src/app/api/v1beta/models/[...path]/convertGeminiToInternal.ts");
const { translateChatRequestToGeminiCli } =
  await import("../../open-sse/translator/request/geminiCli.ts");
const { translateRequest } = await import("../../open-sse/translator/index.ts");
const { FORMATS } = await import("../../open-sse/translator/formats.ts");
const openaiHelper = await import("../../open-sse/translator/helpers/openaiHelper.ts");
const internalMeta = await import("../../open-sse/translator/helpers/internalContentMetadata.ts");
const { openaiToOpenAIResponsesRequest } =
  await import("../../open-sse/translator/request/openai-responses/toResponses.ts");

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>;
type Fn = (...args: unknown[]) => unknown;

/** Resolve an export lazily so a missing one fails the individual test, not the file. */
function exported(mod: unknown, name: string): Fn {
  const fn = (mod as Record<string, unknown>)[name];
  assert.equal(typeof fn, "function", `exports ${name}`);
  return fn as Fn;
}

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

/** Distinctive base64 payload ("R13MEDIAPAYLOAD") so any dump is detectable. */
const B64 = "UjEzTUVESUFQQVlMT0FE";
const PNG_URI = `data:image/png;base64,${B64}`;
const PDF_URI = `data:application/pdf;base64,${B64}`;
const WAV_URI = `data:audio/wav;base64,${B64}`;
const OGG_URI = `data:audio/ogg;base64,${B64}`;
const LEAKED_KEYS = new Set([
  "mime_type",
  "mimeType",
  "thoughtSignature",
  "thought_signature",
  "reasoning_signature",
]);

function findLeaks(payload: unknown, withSignature = false, at = "$", found: string[] = []) {
  if (Array.isArray(payload)) {
    payload.forEach((item, i) => findLeaks(item, withSignature, `${at}[${i}]`, found));
  } else if (payload && typeof payload === "object") {
    for (const [key, value] of Object.entries(payload)) {
      if (
        LEAKED_KEYS.has(key) ||
        key.startsWith("_omniroute") ||
        (withSignature && key === "signature")
      ) {
        found.push(`${at}.${key}`);
      }
      findLeaks(value, withSignature, `${at}.${key}`, found);
    }
  }
  return found;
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

/** Every string anywhere in `payload`. */
function stringsOf(payload: unknown, out: string[] = []): string[] {
  if (typeof payload === "string") out.push(payload);
  else if (Array.isArray(payload)) payload.forEach((item) => stringsOf(item, out));
  else if (payload && typeof payload === "object") {
    for (const value of Object.values(payload)) stringsOf(value, out);
  }
  return out;
}

const TEXT_KEYS = new Set(["text", "refusal", "content", "output", "instructions"]);

/** Every human-readable string (text / refusal / content / output / instructions). */
function textValues(payload: unknown, key = "", out: string[] = []): string[] {
  if (typeof payload === "string") {
    if (TEXT_KEYS.has(key)) out.push(payload);
  } else if (Array.isArray(payload)) {
    payload.forEach((item) => textValues(item, key, out));
  } else if (payload && typeof payload === "object") {
    for (const [k, value] of Object.entries(payload)) textValues(value, k, out);
  }
  return out;
}

function assertNoBase64Dump(payload: unknown, label: string): void {
  for (const text of textValues(payload)) {
    assert.ok(
      !text.includes(B64) && !/;base64,/i.test(text),
      `${label}: base64 payload dumped into text: ${text.slice(0, 120)}`
    );
  }
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

function ingress(body: Json, model = "openai/gpt-4o"): Json {
  return convertGeminiToInternal(body as never, model, false) as Json;
}

function egress(target: string, model: string, body: Json): Json {
  return translateRequest(FORMATS.OPENAI, target, model, structuredClone(body), false, {
    projectId: "p",
  }) as Json;
}

function cli(model: string, body: Json): Json {
  return (translateChatRequestToGeminiCli({ ...structuredClone(body), model }) as Json).body
    .request;
}

function filter(messages: Json[], opts: Json = {}): Json {
  return openaiHelper.filterToOpenAIFormat({ messages }, opts) as Json;
}

function responses(messages: Json[]): Json {
  return openaiToOpenAIResponsesRequest("gpt-4o", { messages }, true, {}) as Json;
}

const CALL = [{ id: "call_1", type: "function", function: { name: "lookup", arguments: "{}" } }];

// ---------------------------------------------------------------------------
// Fixtures: native Gemini media parts and direct internal media blocks
// ---------------------------------------------------------------------------

/** Native /v1beta media parts (ingress → image_url / file / file_url / input_audio). */
const GEMINI_MEDIA: Json[] = [
  { inlineData: { mimeType: "image/png", data: B64 } },
  { fileData: { mimeType: "image/jpeg", fileUri: "https://example.com/photo.jpg" } },
  { inlineData: { mimeType: "application/pdf", data: B64 } },
  { fileData: { mimeType: "application/pdf", fileUri: "https://example.com/doc.pdf" } },
  { fileData: { mimeType: "application/pdf", fileUri: "gs://bucket/doc.pdf" } },
  { fileData: { mimeType: "application/pdf", fileUri: PDF_URI } },
  { inlineData: { mimeType: "audio/wav", data: B64 } },
  { inlineData: { mimeType: "audio/mp3", data: B64 } },
  { inlineData: { mimeType: "audio/ogg", data: B64 } },
];

/** Readable fallback each GEMINI_MEDIA part degrades to where its block is invalid. */
const GEMINI_MEDIA_FALLBACK = [
  "[Attached image (image/png)]",
  "[Attached image: https://example.com/photo.jpg]",
  "[Attached file (application/pdf)]",
  "[Attached file (application/pdf): https://example.com/doc.pdf]",
  "[Attached file (application/pdf): gs://bucket/doc.pdf]",
  "[Attached file (application/pdf)]",
  "[Attached audio (audio/wav)]",
  "[Attached audio (audio/mp3)]",
  "[Attached file (audio/ogg)]",
];

/**
 * A native body: a user turn, a model turn without a call and a signed model turn
 * with a functionCall each carry every media part.
 */
function nativeMatrixBody(): Json {
  const media = () => structuredClone(GEMINI_MEDIA);
  return {
    contents: [
      { role: "user", parts: [{ text: "look" }, ...media()] },
      {
        role: "model",
        parts: [
          { text: "here", thoughtSignature: "SIG_TEXT" },
          ...media().map((p, i) => ({ ...p, thoughtSignature: `SIG_M${i}` })),
        ],
      },
      { role: "user", parts: [{ text: "again" }] },
      {
        role: "model",
        parts: [
          { text: "calling" },
          ...media().map((p, i) => ({ ...p, thoughtSignature: `SIG_C${i}` })),
          { functionCall: { name: "lookup", args: {} }, thoughtSignature: "SIG_CALL" },
        ],
      },
      { role: "user", parts: [{ functionResponse: { name: "lookup", response: { ok: 1 } } }] },
      { role: "user", parts: [{ text: "done?" }] },
    ],
    tools: [{ functionDeclarations: [{ name: "lookup", parameters: { type: "object" } }] }],
  };
}

const SIGNED = { thought_signature: "SIG", _omniroutePart: true };
const PDF_FILE = { file_data: PDF_URI, filename: "a.pdf" };
const PDF_META = { mime_type: "application/pdf" };

/** Direct internal / foreign media blocks with their expected readable fallback. */
const DIRECT_MEDIA: Array<{ block: Json; text: string }> = (
  [
    [{ type: "image_url", image_url: { url: PNG_URI }, ...SIGNED }, "[Attached image (image/png)]"],
    [
      { type: "image_url", image_url: { url: "https://e/x.png" }, mime_type: "image/png" },
      "[Attached image: https://e/x.png]",
    ],
    [{ type: "image", image: PNG_URI }, "[Attached image (image/png)]"],
    [{ type: "image", image: "data:text/plain,hello" }, "[Attached image]"],
    [
      { type: "input_image", image_url: "https://e/i.png", detail: "low" },
      "[Attached image: https://e/i.png]",
    ],
    [
      { type: "file", file: PDF_FILE, ...PDF_META, ...SIGNED },
      "[Attached file (application/pdf): a.pdf]",
    ],
    [{ type: "document", document: { data: PDF_URI } }, "[Attached file (application/pdf)]"],
    [
      { type: "document", document: { url: "https://example.com/a.pdf" } },
      "[Attached file: https://example.com/a.pdf]",
    ],
    [{ type: "input_file", file_id: "file-1", filename: "x.pdf" }, "[Attached file: x.pdf]"],
    [
      { type: "file_url", file_url: { url: PDF_URI }, ...PDF_META },
      "[Attached file (application/pdf)]",
    ],
    [
      { type: "file_url", file_url: { url: "gs://b/x.pdf" }, ...PDF_META },
      "[Attached file (application/pdf): gs://b/x.pdf]",
    ],
    [
      {
        type: "input_audio",
        input_audio: { data: B64, format: "wav" },
        mime_type: "audio/wav",
        thoughtSignature: "S",
      },
      "[Attached audio (audio/wav)]",
    ],
    [{ type: "audio_url", audio_url: { url: WAV_URI } }, "[Attached audio (audio/wav)]"],
    [{ type: "audio_url", audio_url: { url: OGG_URI } }, "[Attached audio (audio/ogg)]"],
    [
      { type: "audio_url", audio_url: { url: "https://example.com/a.wav" } },
      "[Attached audio: https://example.com/a.wav]",
    ],
    [
      { type: "video_url", video_url: { url: "https://e/v.mp4" } },
      "[Attached video: https://e/v.mp4]",
    ],
  ] as Array<[Json, string]>
).map(([block, text]) => ({ block, text }));

const directBlocks = (): Json[] => structuredClone(DIRECT_MEDIA.map((m) => m.block));
const directTexts = DIRECT_MEDIA.map((m) => ({ type: "text", text: m.text }));
const media = (...at: number[]): Json[] => at.map((i) => structuredClone(DIRECT_MEDIA[i].block));
const txt = (text: string): Json => ({ type: "text", text });
const REFUSAL = { type: "refusal", refusal: "I can't help with that.", mime_type: "text/plain" };

// ---------------------------------------------------------------------------
// Shared media fallback helper
// ---------------------------------------------------------------------------

test("R13 describeMediaFallback: concise readable text per media block, never base64", () => {
  const describe = exported(internalMeta, "describeMediaFallback");
  for (const { block, text } of DIRECT_MEDIA)
    assert.equal(describe(block), text, JSON.stringify(block));
  const cases: Array<[Json, string]> = [
    [{ type: "image_url", image_url: PNG_URI }, "[Attached image (image/png)]"],
    [{ type: "image_url", image_url: { url: "" } }, "[Attached image]"],
    [
      { type: "image", source: { type: "base64", media_type: "image/webp", data: B64 } },
      "[Attached image (image/webp)]",
    ],
    [
      { type: "image", source: { type: "url", url: "https://e/s.png" } },
      "[Attached image: https://e/s.png]",
    ],
    [{ type: "image", image: B64 }, "[Attached image]"],
    [{ type: "input_audio", input_audio: { data: B64, format: "mp3" } }, "[Attached audio (mp3)]"],
    [{ type: "input_audio", input_audio: { data: B64 } }, "[Attached audio]"],
    [
      { type: "audio_url", audio_url: "https://e/a.mp3", mime_type: "audio/mpeg" },
      "[Attached audio (audio/mpeg): https://e/a.mp3]",
    ],
    [{ type: "file", file: { file_id: "file-9" } }, "[Attached file: file-9]"],
    [
      { type: "file", file: { file_id: "file-9" }, mime_type: "application/pdf" },
      "[Attached file (application/pdf): file-9]",
    ],
    [
      { type: "file", file: { file_data: B64 }, mime_type: "text/csv" },
      "[Attached file (text/csv)]",
    ],
    [{ type: "file", file: {} }, "[Attached file]"],
    [
      { type: "file", file: { url: "https://e/f.pdf" }, mime_type: "application/pdf" },
      "[Attached file (application/pdf): https://e/f.pdf]",
    ],
    [{ type: "file", file: { name: "notes.txt" } }, "[Attached file: notes.txt]"],
    [
      { type: "document", source: { type: "base64", media_type: "application/pdf", data: B64 } },
      "[Attached file (application/pdf)]",
    ],
    [{ type: "file_url", file_url: { url: "files/abc" } }, "[Attached file: files/abc]"],
    [
      { type: "video_url", video_url: { url: `data:video/mp4;base64,${B64}` } },
      "[Attached video (video/mp4)]",
    ],
    [{ type: "video_url", video_url: {} }, "[Attached video]"],
  ];
  for (const [block, text] of cases) assert.equal(describe(block), text, JSON.stringify(block));
  for (const block of [txt("x"), { type: "refusal", refusal: "no" }, null, "s", 3]) {
    assert.equal(describe(block), null, `not media: ${JSON.stringify(block)}`);
  }
});

test("R13 describeUnsupportedBlockFallback: media, then text, then the block type", () => {
  const unsupported = exported(internalMeta, "describeUnsupportedBlockFallback");
  assert.equal(
    unsupported({ type: "input_audio", input_audio: { data: B64, format: "wav" } }),
    "[Attached audio (wav)]"
  );
  assert.equal(unsupported({ type: "custom", text: "keep me" }), "keep me");
  assert.equal(unsupported({ type: "custom" }), "[Unsupported content block: custom]");
  assert.equal(unsupported({ type: "custom", text: "" }), "[Unsupported content block: custom]");
  assert.equal(unsupported({}), "[Unsupported content block]");
  assert.equal(unsupported(null), "[Unsupported content block]");
});

// ---------------------------------------------------------------------------
// R13-P2-1: OpenAI Chat Completions (filterToOpenAIFormat)
// ---------------------------------------------------------------------------

const CHAT_ALLOWED: Record<string, string[]> = {
  user: ["text", "image_url", "input_audio", "file"],
  assistant: ["text", "refusal"],
  system: ["text"],
  developer: ["text"],
  tool: ["text"],
};

function assertChatShape(out: Json, label: string, { video = false } = {}): void {
  for (const [i, msg] of (out.messages as Json[]).entries()) {
    const content = msg.content;
    if (content === null || content === undefined || typeof content === "string") continue;
    assert.ok(Array.isArray(content), `${label}: messages[${i}].content is an array`);
    const allowed = new Set(CHAT_ALLOWED[msg.role] ?? []);
    if (video && msg.role === "user") allowed.add("video_url");
    for (const block of content) {
      assert.ok(
        allowed.has(block?.type),
        `${label}: messages[${i}] (${msg.role}) carries invalid block ${JSON.stringify(block)}`
      );
    }
  }
  assert.deepEqual(findLeaks(out, true), [], `${label}: leaked internal keys`);
  assertNoBase64Dump(out, label);
}

test("R13-P2-1 OpenAI Chat: VALID_OPENAI_*_TYPES advertise only real Chat Completions types", () => {
  const contentTypes = openaiHelper.VALID_OPENAI_CONTENT_TYPES.join();
  assert.equal(contentTypes, "text,image_url,file,input_audio");
  for (const type of ["image", "document", "audio_url", "file_url", "input_image", "input_file"]) {
    assert.equal(openaiHelper.VALID_OPENAI_MESSAGE_TYPES.includes(type), false, type);
  }
});

test("R13-P2-1 OpenAI Chat: assistant WITHOUT tool_calls keeps only text / refusal", () => {
  const messages = deepFreeze([
    {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "plan" },
        { type: "text", text: "see", thought_signature: "S" },
        REFUSAL,
        ...directBlocks(),
      ],
    },
  ]);
  const out = filter(messages as Json[]);
  assertChatShape(out, "assistant");
  assert.equal(out.messages[0].reasoning_content, "plan");
  assert.deepEqual(out.messages[0].content, [
    { type: "text", text: "see" },
    { type: "refusal", refusal: "I can't help with that." },
    ...directTexts,
  ]);
});

test("R13-P2-1 OpenAI Chat: assistant WITH tool_calls keeps only text / refusal, media-only turn kept", () => {
  const messages = deepFreeze([
    { role: "user", content: "go" },
    {
      role: "assistant",
      content: [
        { type: "text", text: "calling", thought_signature: "S" },
        REFUSAL,
        ...directBlocks(),
      ],
      tool_calls: CALL,
      reasoning_content: "r",
    },
    { role: "tool", tool_call_id: "call_1", content: "ok" },
    { role: "assistant", content: directBlocks().slice(0, 1), tool_calls: CALL },
  ]);
  const out = filter(messages as Json[]);
  assertChatShape(out, "assistant+tool_calls");
  assert.deepEqual(out.messages[1].content, [
    { type: "text", text: "calling" },
    { type: "refusal", refusal: "I can't help with that." },
    ...directTexts,
  ]);
  assert.equal(out.messages[1].reasoning_content, undefined);
  assert.deepEqual(out.messages[3].content, [
    { type: "text", text: "[Attached image (image/png)]" },
  ]);
  assert.equal(out.messages.length, 4, "a media-only tool-call turn is never dropped");

  const kept = filter(messages as Json[], { preserveReasoningContent: true });
  assert.equal(kept.messages[1].reasoning_content, "r");

  // A clean text-only array (and its blocks) is reused verbatim.
  const clean = [
    { type: "text", text: "plain" },
    { type: "refusal", refusal: "no" },
  ];
  const reused = filter([{ role: "assistant", content: clean, tool_calls: CALL }]);
  assert.equal(reused.messages[0].content, clean);
});

test("R13-P2-1 OpenAI Chat: a media-only assistant turn WITHOUT tool_calls survives as text", () => {
  const out = filter([
    { role: "user", content: "draw" },
    { role: "assistant", content: [DIRECT_MEDIA[0].block, DIRECT_MEDIA[11].block] },
  ]);
  assertChatShape(out, "media-only assistant");
  assert.deepEqual(out.messages[1].content, [
    { type: "text", text: "[Attached image (image/png)]" },
    { type: "text", text: "[Attached audio (audio/wav)]" },
  ]);
});

test("R13-P2-1 OpenAI Chat: user turns carry only text / image_url / input_audio / file", () => {
  const messages = deepFreeze([
    { role: "user", content: [{ type: "text", text: "look" }, ...directBlocks()] },
  ]);
  const out = filter(messages as Json[]);
  assertChatShape(out, "user");
  assert.deepEqual(out.messages[0].content, [
    { type: "text", text: "look" },
    { type: "image_url", image_url: { url: PNG_URI } },
    { type: "image_url", image_url: { url: "https://e/x.png" } },
    { type: "image_url", image_url: { url: PNG_URI } },
    { type: "text", text: "[Attached image]" },
    { type: "image_url", image_url: { url: "https://e/i.png", detail: "low" } },
    { type: "file", file: { file_data: PDF_URI, filename: "a.pdf" } },
    { type: "file", file: { file_data: PDF_URI } },
    { type: "text", text: "[Attached file: https://example.com/a.pdf]" },
    { type: "file", file: { file_id: "file-1", filename: "x.pdf" } },
    { type: "file", file: { file_data: PDF_URI } },
    { type: "text", text: "[Attached file (application/pdf): gs://b/x.pdf]" },
    { type: "input_audio", input_audio: { data: B64, format: "wav" } },
    { type: "input_audio", input_audio: { data: B64, format: "wav" } },
    { type: "text", text: "[Attached audio (audio/ogg)]" },
    { type: "text", text: "[Attached audio: https://example.com/a.wav]" },
  ]);

  const video = filter(messages as Json[], { preserveVideoUrl: true });
  assertChatShape(video, "user+video", { video: true });
  assert.deepEqual(video.messages[0].content.at(-1), {
    type: "video_url",
    video_url: { url: "https://e/v.mp4" },
  });
});

test("R13-P2-1 OpenAI Chat: user Claude image source and file url-only blocks", () => {
  const out = filter(
    [
      {
        role: "user",
        content: [
          { type: "image", source: { type: "base64", media_type: "IMAGE/PNG", data: B64 } },
          { type: "image", source: { type: "url", url: "https://e/s.png" } },
          { type: "file", file: { url: "https://e/f.pdf" }, mime_type: "application/pdf" },
          { type: "file", file: { name: "notes.txt", content: "hello" } },
          {
            type: "image_url",
            image_url: { url: "https://e/c.png" },
            cache_control: { type: "ephemeral" },
          },
        ],
      },
    ],
    { preserveCacheControl: true }
  );
  assertChatShape(out, "user foreign");
  assert.deepEqual(out.messages[0].content, [
    { type: "image_url", image_url: { url: PNG_URI } },
    { type: "image_url", image_url: { url: "https://e/s.png" } },
    { type: "text", text: "[Attached file (application/pdf): https://e/f.pdf]" },
    { type: "text", text: "[notes.txt]\nhello" },
    {
      type: "image_url",
      image_url: { url: "https://e/c.png" },
      cache_control: { type: "ephemeral" },
    },
  ]);
});

test("R13-P2-1 OpenAI Chat: system / developer / tool carry only text (data: file_url too)", () => {
  const messages = deepFreeze([
    { role: "system", content: [{ type: "text", text: "sys" }, ...directBlocks()] },
    { role: "developer", content: [DIRECT_MEDIA[12].block, "bare"] },
    { role: "user", content: "go" },
    { role: "assistant", content: null, tool_calls: CALL },
    {
      role: "tool",
      tool_call_id: "call_1",
      content: [{ type: "text", text: "r" }, ...directBlocks()],
    },
  ]);
  const out = filter(messages as Json[]);
  assertChatShape(out, "system/developer/tool");
  assert.deepEqual(out.messages[0].content, [{ type: "text", text: "sys" }, ...directTexts]);
  assert.equal(out.messages[1].role, "system");
  assert.deepEqual(out.messages[1].content, [
    { type: "text", text: "[Attached audio (audio/wav)]" },
    { type: "text", text: "bare" },
  ]);
  assert.deepEqual(out.messages[4].content, [{ type: "text", text: "r" }, ...directTexts]);
  assert.ok(
    out.messages[4].content.some((b: Json) => b.text === "[Attached file (application/pdf)]"),
    "a data: file_url on a tool turn is text, never a file part"
  );

  // String content and an already-clean tool text array are untouched.
  const toolContent = [{ type: "text", text: "clean" }];
  const plain = filter([
    { role: "system", content: "s" },
    { role: "user", content: "u" },
    { role: "assistant", content: null, tool_calls: CALL },
    { role: "tool", tool_call_id: "call_1", content: toolContent },
  ]);
  assert.equal(plain.messages[0].content, "s");
  assert.equal(plain.messages[3].content, toolContent);
});

test("R13-P2-1 OpenAI Chat egress (native /v1beta): every role honors its schema", () => {
  const body = ingress(nativeMatrixBody());
  const snapshot = structuredClone(body);
  const out = egress(FORMATS.OPENAI, "gpt-4o", body);
  assertChatShape(out, "openai egress");
  assert.deepEqual(body, snapshot, "ingress body not mutated");

  const messages = out.messages as Json[];
  const user = messages[0];
  assert.deepEqual(
    collect(user.content, (n) => n.type === "input_audio").map((b) => b.input_audio.format),
    ["wav", "mp3"],
    "user inline WAV / MP3 stay input_audio"
  );
  const assistants = messages.filter((m) => m.role === "assistant");
  assert.equal(assistants.length, 2);
  assert.deepEqual(assistants[0].content, [
    { type: "text", text: "here" },
    ...GEMINI_MEDIA_FALLBACK.map((text) => ({ type: "text", text })),
  ]);
  assert.ok(assistants[1].tool_calls, "tool-call turn keeps its calls");
  assert.deepEqual(assistants[1].content, [
    { type: "text", text: "calling" },
    ...GEMINI_MEDIA_FALLBACK.map((text) => ({ type: "text", text })),
  ]);
  assert.equal(collect(out, (n) => n.type === "input_audio").length, 2, "user turn only");
});

// ---------------------------------------------------------------------------
// R13-P2-2: OpenAI Responses
// ---------------------------------------------------------------------------

const RESPONSES_INPUT = new Set(["input_text", "input_image", "input_file"]);
const RESPONSES_OUTPUT = new Set(["output_text", "refusal"]);

function assertResponsesShape(out: Json, label: string): void {
  for (const [i, item] of (out.input as Json[]).entries()) {
    if (item.type === "message") {
      const allowed = item.role === "assistant" ? RESPONSES_OUTPUT : RESPONSES_INPUT;
      for (const part of item.content as Json[]) {
        assert.ok(
          allowed.has(part?.type),
          `${label}: input[${i}] (${item.role}) carries invalid part ${JSON.stringify(part)}`
        );
      }
      if (item.role === "system" || item.role === "developer") {
        for (const part of item.content as Json[]) assert.equal(part.type, "input_text");
      }
    }
    if (item.type === "function_call_output" && Array.isArray(item.output)) {
      for (const part of item.output as Json[]) {
        assert.ok(
          RESPONSES_INPUT.has(part?.type),
          `${label}: input[${i}] tool output carries invalid part ${JSON.stringify(part)}`
        );
      }
    }
  }
  assert.deepEqual(findLeaks(out), [], `${label}: leaked internal keys`);
  assertNoBase64Dump(out, label);
}

test("R13-P2-2 Responses user: audio becomes input_text, foreign media input_image / input_file", () => {
  const messages = deepFreeze([
    { role: "user", content: [{ type: "text", text: "hi" }, ...directBlocks()] },
  ]);
  const out = responses(messages as Json[]);
  assertResponsesShape(out, "responses user");
  assert.deepEqual(out.input[0].content, [
    { type: "input_text", text: "hi" },
    { type: "input_image", image_url: PNG_URI },
    { type: "input_image", image_url: "https://e/x.png" },
    { type: "input_image", image_url: PNG_URI, detail: "auto" },
    { type: "input_text", text: "[Attached image]" },
    { type: "input_image", image_url: "https://e/i.png", detail: "low" },
    { type: "input_file", file_data: PDF_URI, filename: "a.pdf" },
    { type: "input_file", file_data: PDF_URI },
    { type: "input_file", file_url: "https://example.com/a.pdf" },
    { type: "input_file", file_id: "file-1", filename: "x.pdf" },
    { type: "input_file", file_data: PDF_URI },
    { type: "input_text", text: "[Attached file (application/pdf): gs://b/x.pdf]" },
    { type: "input_text", text: "[Attached audio (audio/wav)]" },
    { type: "input_text", text: "[Attached audio (audio/wav)]" },
    { type: "input_text", text: "[Attached audio (audio/ogg)]" },
    { type: "input_text", text: "[Attached audio: https://example.com/a.wav]" },
    { type: "input_text", text: "[Attached video: https://e/v.mp4]" },
  ]);
});

test("R13-P2-2 Responses user: file guards (gs:// url, data: url, empty)", () => {
  const out = responses([
    {
      role: "user",
      content: [
        { type: "document", document: { url: "gs://b/d.pdf" }, mime_type: "application/pdf" },
        { type: "file", file: { file_url: PDF_URI, filename: "d.pdf" } },
        { type: "file", file: {} },
        { type: "input_image", file_id: "file-img" },
        { type: "custom_block", text: "carried" },
      ],
    },
  ]);
  assertResponsesShape(out, "responses file guards");
  assert.deepEqual(out.input[0].content, [
    { type: "input_text", text: "[Attached file (application/pdf): gs://b/d.pdf]" },
    { type: "input_file", file_data: PDF_URI, filename: "d.pdf" },
    { type: "input_text", text: "[Attached file]" },
    { type: "input_image", file_id: "file-img" },
    { type: "input_text", text: "carried" },
  ]);
});

test("R13-P2-1 Responses assistant: only output_text / refusal, refusal verbatim", () => {
  const messages = deepFreeze([
    { role: "user", content: "go" },
    {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "plan" },
        { type: "text", text: "see", thought_signature: "S" },
        REFUSAL,
        ...directBlocks(),
      ],
      tool_calls: CALL,
    },
    { role: "tool", tool_call_id: "call_1", content: "ok" },
    { role: "assistant", content: directBlocks() },
  ]);
  const out = responses(messages as Json[]);
  assertResponsesShape(out, "responses assistant");
  const assistants = (out.input as Json[]).filter((i) => i.role === "assistant");
  assert.equal(assistants.length, 2);
  const expectedMedia = DIRECT_MEDIA.map(({ block, text }) => ({
    type: "output_text",
    // A remote image_url keeps its historical `[Image: url]` wording.
    text:
      block.type === "image_url" && !String(block.image_url.url).startsWith("data:")
        ? `[Image: ${block.image_url.url}]`
        : text,
  }));
  assert.deepEqual(assistants[0].content, [
    { type: "output_text", text: "see" },
    { type: "refusal", refusal: "I can't help with that." },
    ...expectedMedia,
  ]);
  assert.deepEqual(assistants[1].content, expectedMedia);
});

test("R13-P2-2 Responses tool output: only input_text / input_image / input_file", () => {
  const out = responses([
    { role: "user", content: "go" },
    { role: "assistant", content: null, tool_calls: CALL },
    {
      role: "tool",
      tool_call_id: "call_1",
      content: [{ type: "text", text: "r", mime_type: "text/plain" }, ...directBlocks()],
    },
  ]);
  assertResponsesShape(out, "responses tool");
  const output = (out.input as Json[]).find((i) => i.type === "function_call_output")?.output;
  assert.deepEqual(output[0], { type: "input_text", text: "r" });
  assert.deepEqual(output[1], { type: "input_image", image_url: PNG_URI });
  assert.deepEqual(output[2], { type: "input_image", image_url: "https://e/x.png" });
  assert.deepEqual(output[6], { type: "input_file", file_data: PDF_URI, filename: "a.pdf" });
  assert.deepEqual(output[12], { type: "input_text", text: "[Attached audio (audio/wav)]" });
  assert.deepEqual(output[13], { type: "input_text", text: "[Attached audio (audio/wav)]" });
  assert.equal(collect(output, (n) => /audio|file_url|image_url$/.test(String(n.type))).length, 0);
});

test("R13-P2-2 Responses system / developer: media degrades to input_text", () => {
  const out = responses([
    { role: "system", content: [{ type: "text", text: "sys" }, DIRECT_MEDIA[11].block] },
    { role: "user", content: "go" },
    { role: "developer", content: [{ type: "text", text: "dev" }, DIRECT_MEDIA[9].block] },
  ]);
  assertResponsesShape(out, "responses system");
  assert.equal(out.instructions, "sys\n\n[Attached audio (audio/wav)]");
  const developer = (out.input as Json[]).find((i) => i.role === "developer");
  assert.deepEqual(developer?.content, [
    { type: "input_text", text: "dev" },
    { type: "input_text", text: "[Attached file (application/pdf)]" },
  ]);
});

test("R13-P2-2 Responses egress (native /v1beta): every role honors its schema", () => {
  const body = ingress(nativeMatrixBody());
  const out = egress(FORMATS.OPENAI_RESPONSES, "gpt-4o", body);
  assertResponsesShape(out, "responses egress");
  const user = (out.input as Json[]).find((i) => i.role === "user");
  assert.deepEqual(
    (user?.content as Json[]).filter((p) => /Attached audio/.test(String(p.text))),
    [
      { type: "input_text", text: "[Attached audio (audio/wav)]" },
      { type: "input_text", text: "[Attached audio (audio/mp3)]" },
    ]
  );
  for (const assistant of (out.input as Json[]).filter((i) => i.role === "assistant")) {
    const texts = (assistant.content as Json[]).map((p) => p.text);
    assert.ok(texts.includes("[Attached audio (audio/wav)]"), "assistant audio as output_text");
    assert.ok(texts.includes("[Attached file (application/pdf)]"), "assistant PDF as output_text");
    assert.ok(texts.includes("[Image: https://example.com/photo.jpg]"), "assistant remote image");
  }
});

// ---------------------------------------------------------------------------
// Claude, Cursor, Kiro
// ---------------------------------------------------------------------------

const INVALID_FOREIGN =
  /^(input_audio|audio_url|file_url|file|input_image|input_file|image_url|video_url|audio)$/;

function assertForeignClean(out: Json, label: string): void {
  assert.deepEqual(
    collect(out, (n) => INVALID_FOREIGN.test(String(n.type))).map((n) => n.type),
    [],
    `${label}: invalid foreign blocks`
  );
  assert.deepEqual(findLeaks(out), [], `${label}: leaked internal keys`);
  assertNoBase64Dump(out, label);
}

test("R13 Claude egress (native /v1beta): readable media text, zero invalid blocks", () => {
  const out = egress(FORMATS.CLAUDE, "claude-sonnet-4-5", ingress(nativeMatrixBody()));
  assertForeignClean(out, "claude");
  const messages = out.messages as Json[];
  const userTexts = (messages[0].content as Json[])
    .filter((b) => b.type === "text")
    .map((b) => b.text);
  for (const text of [
    "[Attached audio (audio/wav)]",
    "[Attached audio (audio/mp3)]",
    "[Attached file (audio/ogg)]",
  ]) {
    assert.ok(userTexts.includes(text), `claude user keeps ${text}`);
  }
  for (const msg of messages.filter((m) => m.role === "assistant")) {
    for (const block of msg.content as Json[]) {
      assert.ok(
        ["text", "thinking", "redacted_thinking", "tool_use"].includes(block.type),
        `claude assistant block ${block.type}`
      );
    }
    const texts = (msg.content as Json[]).map((b) => b.text);
    for (const text of GEMINI_MEDIA_FALLBACK)
      assert.ok(texts.includes(text), `claude assistant ${text}`);
  }
});

const OGG_FILE = { type: "file", file: { file_data: OGG_URI }, mime_type: "audio/ogg" };
const SIGNED_TEXT = { type: "text", text: "r", mime_type: "text/plain", thought_signature: "S" };

test("R13 Claude egress: user audio / document / unsupported file and tool_result media", () => {
  const out = egress(FORMATS.CLAUDE, "claude-sonnet-4-5", {
    model: "x",
    messages: [
      { role: "user", content: [txt("listen"), ...media(11, 14, 7), OGG_FILE] },
      { role: "assistant", content: [txt("calling"), ...directBlocks()], tool_calls: CALL },
      { role: "tool", tool_call_id: "call_1", content: [SIGNED_TEXT, ...directBlocks()] },
    ],
  });
  assertForeignClean(out, "claude direct");
  const [user, assistant, toolTurn] = out.messages as Json[];
  assert.deepEqual(user.content.slice(1), [
    { type: "text", text: "[Attached audio (audio/wav)]" },
    { type: "text", text: "[Attached audio: https://example.com/a.wav]" },
    { type: "text", text: "[Attached file: https://example.com/a.pdf]" },
    { type: "text", text: "[Attached file (audio/ogg)]" },
  ]);
  const assistantTexts = (assistant.content as Json[])
    .filter((b) => b.type === "text")
    .map((b) => b.text);
  assert.deepEqual(assistantTexts, ["calling", ...DIRECT_MEDIA.map((m) => m.text)]);
  const toolResult = (toolTurn.content as Json[]).find((b) => b.type === "tool_result") as Json;
  for (const block of toolResult.content as Json[]) {
    assert.ok(
      ["text", "image", "document"].includes(block.type),
      `tool_result block ${block.type}`
    );
  }
  assert.deepEqual(toolResult.content[0], { type: "text", text: "r" });
  assert.ok(toolResult.content.some((b: Json) => b.text === "[Attached audio (audio/wav)]"));
});

test("R13 Cursor egress: media degrades to readable text on every role", () => {
  const out = egress(FORMATS.CURSOR, "gpt-4o", {
    model: "x",
    messages: [
      { role: "system", content: [txt("sys"), ...media(0)] },
      { role: "user", content: [txt("look"), ...media(11, 1, 14)] },
      { role: "assistant", content: [txt("calling"), ...media(0, 5)], tool_calls: CALL },
      { role: "tool", tool_call_id: "call_1", content: [txt("r"), ...media(11, 9)] },
      { role: "assistant", content: media(6, 12) },
    ],
  });
  assert.deepEqual(findLeaks(out), [], "cursor leaks");
  assertNoBase64Dump(out, "cursor");
  const messages = out.messages as Json[];
  assert.equal(messages[0].content, "[System Instructions]\nsys\n[Attached image (image/png)]");
  assert.deepEqual(messages[1].content, [
    {
      type: "text",
      text: "look\n[Attached audio (audio/wav)]\n[Attached audio: https://example.com/a.wav]",
    },
    { type: "image_url", image_url: { url: "https://e/x.png" } },
  ]);
  assert.equal(
    messages[2].content,
    "calling\n[Attached image (image/png)]\n[Attached file (application/pdf): a.pdf]"
  );
  const toolResult = messages.find((m) => String(m.content).includes("<tool_result>"));
  assert.match(
    toolResult?.content,
    /<result>r\n\[Attached audio \(audio\/wav\)\]\n\[Attached file \(application\/pdf\)\]<\/result>/
  );
  assert.equal(
    messages.at(-1)?.content,
    "[Attached file (application/pdf)]\n[Attached audio (audio/wav)]"
  );
});

test("R13 Kiro egress: media degrades to readable text, tool results never dump base64", () => {
  const out = egress(FORMATS.KIRO, "claude-sonnet-4.5", {
    model: "x",
    messages: [
      { role: "user", content: [txt("listen"), ...media(11, 6)] },
      { role: "assistant", content: [txt("calling"), ...media(0, 14)], tool_calls: CALL },
      { role: "tool", tool_call_id: "call_1", content: [txt("r"), ...media(11, 5, 13)] },
      { role: "user", content: "next" },
    ],
  });
  assert.deepEqual(findLeaks(out), [], "kiro leaks");
  assertNoBase64Dump(out, "kiro");
  const all = stringsOf(out).join("\n");
  for (const text of [
    "[Attached audio (audio/wav)]",
    "[Attached file (application/pdf)]",
    "[Attached image (image/png)]",
    "[Attached audio: https://example.com/a.wav]",
    "[Attached file (application/pdf): a.pdf]",
    "[Attached audio (audio/ogg)]",
  ]) {
    assert.ok(all.includes(text), `kiro keeps ${text}`);
  }
  assert.equal(all.includes('"input_audio"'), false, "no serialized input_audio block");
});

// ---------------------------------------------------------------------------
// Controls: Gemini / Antigravity / gemini-cli keep signed media verbatim
// ---------------------------------------------------------------------------

function signedControlBody(): Json {
  return {
    contents: [
      {
        role: "user",
        parts: [
          { text: "listen" },
          { inlineData: { mimeType: "audio/wav", data: B64 } },
          { inlineData: { mimeType: "audio/mp3", data: B64 } },
        ],
      },
      {
        role: "model",
        parts: [
          { inlineData: { mimeType: "image/png", data: B64 }, thoughtSignature: "sig_png" },
          { inlineData: { mimeType: "application/pdf", data: B64 }, thoughtSignature: "sig_pdf" },
          { inlineData: { mimeType: "audio/wav", data: B64 }, thoughtSignature: "sig_wav" },
          { functionCall: { name: "lookup", args: {} }, thoughtSignature: "sig_fn" },
        ],
      },
      { role: "user", parts: [{ functionResponse: { name: "lookup", response: { ok: 1 } } }] },
      { role: "user", parts: [{ text: "more" }] },
    ],
    tools: [{ functionDeclarations: [{ name: "lookup", parameters: { type: "object" } }] }],
  };
}

function assertSignedRoundTrip(contents: Json[], label: string): void {
  const userParts = (contents.find((c) => c.role === "user")?.parts ?? []) as Json[];
  assert.deepEqual(
    userParts.filter((p) => p.inlineData),
    [
      { inlineData: { mimeType: "audio/wav", data: B64 } },
      { inlineData: { mimeType: "audio/mp3", data: B64 } },
    ],
    `${label}: user inline audio verbatim`
  );
  const modelMedia = contents
    .filter((c) => c.role === "model")
    .flatMap((c) => c.parts as Json[])
    .filter((p) => p.inlineData);
  assert.deepEqual(
    modelMedia.map((p) => [p.inlineData.mimeType, p.inlineData.data, p.thoughtSignature]),
    [
      ["image/png", B64, "sig_png"],
      ["application/pdf", B64, "sig_pdf"],
      ["audio/wav", B64, "sig_wav"],
    ],
    `${label}: signed assistant media verbatim`
  );
}

test("R13 control: Gemini, Antigravity and gemini-cli round-trip signed media verbatim", () => {
  const body = ingress(signedControlBody(), "gemini/gemini-3.1-pro");
  assertSignedRoundTrip(egress(FORMATS.GEMINI, "gemini-3.1-pro", body).contents, "gemini");
  assertSignedRoundTrip(
    egress(FORMATS.ANTIGRAVITY, "gemini-3.1-pro", body).request.contents,
    "antigravity"
  );
  assertSignedRoundTrip(cli("gemini-3.1-pro", body).contents, "gemini-cli");
});
