// /v1beta (agy / @google/genai) parity — Round 3 review remediation regressions:
//   - R3-P2-1: a signed `thought: true` part carries its thoughtSignature into the
//     signature-less `functionCall` that follows it, so Gemini egress keeps a native
//     signed functionCall (not inert text / the skip_thought_signature_validator
//     sentinel), while the message-level reasoning_signature is still recorded;
//   - R3-P2-2: HTTP(S) `image/*` `fileData` parts become OpenAI `image_url` (with
//     the caller MIME kept for Gemini-family round-trips), and OpenAI Chat egress
//     strips that `mime_type` without mutating the caller's content blocks.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-v1beta-agy-r3-"));

const { convertGeminiToInternal } =
  await import("../../src/app/api/v1beta/models/[...path]/convertGeminiToInternal.ts");
const { translateChatRequestToGeminiCli } =
  await import("../../open-sse/translator/request/geminiCli.ts");
const { translateRequest } = await import("../../open-sse/translator/index.ts");
const { FORMATS } = await import("../../open-sse/translator/formats.ts");
const { filterToOpenAIFormat } = await import("../../open-sse/translator/helpers/openaiHelper.ts");
const { clearGeminiThoughtSignatures, setGeminiThoughtSignatureMode } =
  await import("../../open-sse/services/geminiThoughtSignatureStore.ts");

// Loosely-typed view of translated payloads for deep assertions.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>;

const user = (text: string) => ({ role: "user", parts: [{ text }] });
/** Structurally valid Gemini thought signature, distinct per `n`. */
const realSig = (n: number) => `R${Buffer.from([0x12, 0x03, 0x0a, 0x01, n]).toString("base64")}`;

function ingress(body: Json, model = "gemini/gemini-3-pro-preview"): Json {
  return convertGeminiToInternal(body as never, model, false) as Json;
}

function toGemini(body: Json): Json {
  return translateRequest(
    FORMATS.OPENAI,
    FORMATS.GEMINI,
    "gemini-2.5-pro",
    structuredClone(body),
    false
  ) as Json;
}

function toAntigravity(body: Json): Json {
  return translateRequest(
    FORMATS.OPENAI,
    FORMATS.ANTIGRAVITY,
    "gemini-3-pro-preview",
    structuredClone(body),
    false,
    { projectId: "p" }
  ) as Json;
}

function toGeminiCli(body: Json): Json {
  return translateChatRequestToGeminiCli({
    ...structuredClone(body),
    model: "gemini-3-pro-preview",
  }).body as Json;
}

function toOpenAI(body: Json): Json {
  return translateRequest(FORMATS.OPENAI, FORMATS.OPENAI, "gpt-4o", body, false) as Json;
}

const allParts = (contents: Json[]): Json[] => contents.flatMap((c) => c.parts ?? []);

// ---------------------------------------------------------------------------
// R3-P2-1: thought-part signature carries into the following functionCall
// ---------------------------------------------------------------------------

function thoughtThenCall(sigFromThought: string, sigExplicit?: string): Json {
  return {
    contents: [
      user("look it up"),
      {
        role: "model",
        parts: [
          { thought: true, text: "thinking...", thoughtSignature: sigFromThought },
          {
            functionCall: { id: "call_1", name: "lookup", args: { q: "x" } },
            ...(sigExplicit ? { thoughtSignature: sigExplicit } : {}),
          },
        ],
      },
      {
        role: "user",
        parts: [{ functionResponse: { id: "call_1", name: "lookup", response: { ok: 1 } } }],
      },
    ],
  };
}

const assistantTurn = (out: Json): Json =>
  out.messages.find((m: Json) => m.role === "assistant" && Array.isArray(m.tool_calls));

test("R3-P2-1: ingress carries the thought signature onto the following functionCall", () => {
  const msg = assistantTurn(ingress(thoughtThenCall("sig_from_thought")));
  assert.ok(msg, "assistant tool_calls turn present");
  assert.equal(msg.reasoning_content, "thinking...");
  assert.equal(msg.reasoning_signature, "sig_from_thought");
  assert.equal(msg.tool_calls.length, 1);
  assert.equal(msg.tool_calls[0].function.name, "lookup");
  assert.equal(msg.tool_calls[0].thoughtSignature, "sig_from_thought");
});

test("R3-P2-1: standard Gemini egress (bypass, empty cache) keeps a signed functionCall", (t) => {
  setGeminiThoughtSignatureMode("bypass");
  t.after(() => clearGeminiThoughtSignatures());
  const sig = realSig(7);
  const out = toGemini(ingress(thoughtThenCall(sig)));
  const parts = allParts(out.contents);
  const call = parts.find((p) => p.functionCall?.name === "lookup");
  assert.ok(call, `native functionCall present: ${JSON.stringify(parts)}`);
  assert.equal(call.thoughtSignature, sig);
  assert.equal(
    parts.some((p) => typeof p.text === "string" && p.text.includes("lookup")),
    false,
    "tool call was not degraded to inert historical text"
  );
});

test("R3-P2-1: gemini-cli egress (empty cache) keeps the real signature, not the sentinel", (t) => {
  t.after(() => clearGeminiThoughtSignatures());
  for (const sig of [realSig(8), "sig_from_thought"]) {
    const out = toGeminiCli(ingress(thoughtThenCall(sig)));
    const call = allParts(out.request.contents).find((p) => p.functionCall?.name === "lookup");
    assert.ok(call, "native functionCall present");
    assert.equal(call.thoughtSignature, sig);
    assert.notEqual(call.thoughtSignature, "skip_thought_signature_validator");
  }
});

test("R3-P2-1 control: thought-only turn keeps reasoning_signature and no tool_calls", () => {
  const out = ingress({
    contents: [
      user("hi"),
      {
        role: "model",
        parts: [{ thought: true, text: "thinking...", thoughtSignature: "sig_from_thought" }],
      },
    ],
  });
  const msg = out.messages.find((m: Json) => m.role === "assistant");
  assert.ok(msg);
  assert.equal(msg.reasoning_content, "thinking...");
  assert.equal(msg.reasoning_signature, "sig_from_thought");
  assert.equal("tool_calls" in msg, false);
});

test("R3-P2-1 control: an explicit functionCall signature wins over the thought's", () => {
  const msg = assistantTurn(ingress(thoughtThenCall("sig_from_thought", "sig_explicit")));
  assert.equal(msg.tool_calls[0].thoughtSignature, "sig_explicit");
  assert.equal(msg.reasoning_signature, "sig_from_thought");
});

test("R3-P2-1: the carried signature is consumed by the first functionCall only", () => {
  const out = ingress({
    contents: [
      {
        role: "model",
        parts: [
          { thought: true, text: "t", thoughtSignature: "sig_from_thought" },
          { functionCall: { id: "call_a", name: "fa", args: {} } },
          { functionCall: { id: "call_b", name: "fb", args: {} } },
        ],
      },
    ],
  });
  const msg = assistantTurn(out);
  assert.equal(msg.tool_calls[0].thoughtSignature, "sig_from_thought");
  assert.equal("thoughtSignature" in msg.tool_calls[1], false);
});

test("R3-P2-1 control: OpenAI egress strips reasoning_signature and thoughtSignature", () => {
  const out = toOpenAI(ingress(thoughtThenCall("sig_from_thought", "sig_explicit"), "gpt-4o"));
  const msg = assistantTurn(out);
  assert.ok(msg, "assistant tool_calls turn present");
  assert.equal("reasoning_signature" in msg, false);
  assert.equal("thoughtSignature" in msg, false);
  for (const tc of msg.tool_calls) {
    assert.equal("thoughtSignature" in tc, false);
    assert.equal("thought_signature" in tc, false);
  }
});

// ---------------------------------------------------------------------------
// R3-P2-2: HTTP(S) image fileData → image_url; OpenAI egress strips mime_type
// ---------------------------------------------------------------------------

const HTTP_IMAGES = [
  { fileUri: "https://example.com/photo.png", mimeType: "image/png" },
  { fileUri: "http://example.com/pic.jpg", mimeType: "IMAGE/JPEG" },
];

function fileDataBody(fileData: Json): Json {
  return { contents: [{ role: "user", parts: [{ text: "see" }, { fileData }] }] };
}

/** Media content part emitted at ingress for a single fileData part. */
function ingressMedia(fileData: Json, model?: string): Json {
  const msg = ingress(fileDataBody(fileData), model).messages[0];
  assert.ok(Array.isArray(msg.content), "media keeps array content");
  return msg.content.find((p: Json) => p.type !== "text");
}

test("R3-P2-2: ingress maps HTTP(S) image fileData to image_url with mime_type", () => {
  for (const { fileUri, mimeType } of HTTP_IMAGES) {
    assert.deepEqual(ingressMedia({ fileUri, mimeType }), {
      type: "image_url",
      image_url: { url: fileUri },
      mime_type: mimeType,
    });
  }
  // snake_case native shape too
  assert.deepEqual(
    ingressMedia({ file_uri: "https://example.com/a.webp", mime_type: "image/webp" }),
    { type: "image_url", image_url: { url: "https://example.com/a.webp" }, mime_type: "image/webp" }
  );
});

test("R3-P2-2: filterToOpenAIFormat strips mime_type without mutating the caller", () => {
  const block = {
    type: "image_url",
    image_url: { url: "https://example.com/photo.png" },
    mime_type: "image/png",
    mimeType: "image/png",
  };
  const body = { messages: [{ role: "user", content: [{ type: "text", text: "see" }, block] }] };
  const out = filterToOpenAIFormat(body) as Json;
  assert.deepEqual(out.messages[0].content[1], {
    type: "image_url",
    image_url: { url: "https://example.com/photo.png" },
  });
  assert.equal(block.mime_type, "image/png", "caller block not mutated");
  assert.equal(block.mimeType, "image/png", "caller block not mutated");
});

test("R3-P2-2: filterToOpenAIFormat keeps image_url detail and opted-in cache_control", () => {
  const block = {
    type: "image_url",
    image_url: { url: "https://example.com/photo.png", detail: "high" },
    mime_type: "image/png",
    cache_control: { type: "ephemeral" },
  };
  const out = filterToOpenAIFormat(
    { messages: [{ role: "user", content: [block] }] },
    { preserveCacheControl: true }
  ) as Json;
  assert.deepEqual(out.messages[0].content[0], {
    type: "image_url",
    image_url: { url: "https://example.com/photo.png", detail: "high" },
    cache_control: { type: "ephemeral" },
  });
  assert.equal(block.mime_type, "image/png");
});

test("R3-P2-2: filterToOpenAIFormat degrades assistant tool_calls media to text, zero mime_type", () => {
  const block = {
    type: "image_url",
    image_url: { url: "https://example.com/photo.png" },
    mime_type: "image/png",
  };
  const msg = {
    role: "assistant",
    content: [{ type: "text", text: "here" }, block],
    tool_calls: [{ id: "c1", type: "function", function: { name: "f", arguments: "{}" } }],
  };
  const out = filterToOpenAIFormat({ messages: [msg] }) as Json;
  // OpenAI Chat assistant turns carry only text / refusal (R13-P2-1).
  assert.deepEqual(out.messages[0].content, [
    { type: "text", text: "here" },
    { type: "text", text: "[Attached image: https://example.com/photo.png]" },
  ]);
  assert.equal(JSON.stringify(out).includes("mime_type"), false);
  assert.equal(out.messages[0].tool_calls.length, 1);
  assert.equal(block.mime_type, "image/png", "caller block not mutated");
  assert.equal(msg.content[1], block, "caller message content not replaced");
});

test("R3-P2-2: OpenAI Chat egress emits a strict image_url (no file_url / mime_type)", () => {
  for (const { fileUri, mimeType } of HTTP_IMAGES) {
    const internal = ingress(fileDataBody({ fileUri, mimeType }), "openai/gpt-4o");
    const original = internal.messages[0].content.find((p: Json) => p.type === "image_url");
    const out = toOpenAI(internal);
    const content: Json[] = out.messages[0].content;
    assert.equal(
      content.some((p) => p.type === "file_url"),
      false,
      "no file_url"
    );
    assert.deepEqual(
      content.find((p) => p.type !== "text"),
      { type: "image_url", image_url: { url: fileUri } }
    );
    assert.equal(original.mime_type, mimeType, "ingress block not mutated by egress");
  }
});

test("R3-P2-2: Claude egress emits a url image block", () => {
  const out = translateRequest(
    FORMATS.OPENAI,
    FORMATS.CLAUDE,
    "claude-sonnet-4-5",
    ingress(fileDataBody(HTTP_IMAGES[0]), "claude/claude-sonnet-4-5"),
    false
  ) as Json;
  const blocks: Json[] = out.messages.flatMap((m: Json) =>
    Array.isArray(m.content) ? m.content : []
  );
  const image = blocks.find((b) => b.type === "image");
  assert.deepEqual(image, {
    type: "image",
    source: { type: "url", url: "https://example.com/photo.png" },
  });
  assert.equal(
    blocks.some((b) => "mime_type" in b || b.type === "file_url"),
    false
  );
});

test("R3-P2-2: OpenAI Responses egress emits input_image", () => {
  const out = translateRequest(
    FORMATS.OPENAI,
    FORMATS.OPENAI_RESPONSES,
    "gpt-4o",
    ingress(fileDataBody(HTTP_IMAGES[0]), "openai/gpt-4o"),
    false
  ) as Json;
  const items: Json[] = out.input.flatMap((i: Json) => (Array.isArray(i.content) ? i.content : []));
  const image = items.find((p) => p.type !== "input_text");
  assert.deepEqual(image, { type: "input_image", image_url: "https://example.com/photo.png" });
  assert.equal(
    items.some((p) => p.type === "file_url" || "mime_type" in p),
    false
  );
});

test("R3-P2-2: Gemini, Antigravity and gemini-cli round-trip to native fileData", () => {
  for (const { fileUri, mimeType } of HTTP_IMAGES) {
    const internal = ingress(fileDataBody({ fileUri, mimeType }));
    const targets: Array<[string, Json[]]> = [
      ["gemini", toGemini(internal).contents],
      ["antigravity", toAntigravity(internal).request.contents],
      ["gemini-cli", toGeminiCli(internal).request.contents],
    ];
    for (const [label, contents] of targets) {
      const file = allParts(contents).find((p) => p.fileData);
      assert.deepEqual(file, { fileData: { fileUri, mimeType } }, `${label}: ${fileUri}`);
    }
  }
});

test("R3-P2-2 control: non-HTTP, non-image and MIME-less fileData stay file_url", () => {
  const cases: Json[] = [
    { fileUri: "gs://bucket/img.png", mimeType: "image/png" },
    { fileUri: "files/abc123", mimeType: "image/png" },
    { fileUri: "https://example.com/doc.pdf", mimeType: "application/pdf" },
    { fileUri: "https://example.com/no-mime" },
  ];
  for (const fileData of cases) {
    const media = ingressMedia(fileData);
    assert.deepEqual(
      media,
      {
        type: "file_url",
        file_url: { url: fileData.fileUri },
        ...(fileData.mimeType ? { mime_type: fileData.mimeType } : {}),
      },
      fileData.fileUri
    );
    const internal = ingress(fileDataBody(fileData));
    const targets: Array<[string, Json[]]> = [
      ["gemini", toGemini(internal).contents],
      ["antigravity", toAntigravity(internal).request.contents],
      ["gemini-cli", toGeminiCli(internal).request.contents],
    ];
    for (const [label, contents] of targets) {
      const file = allParts(contents).find((p) => p.fileData);
      assert.ok(file, `${label}: ${fileData.fileUri} round-trips to fileData`);
      assert.equal(file.fileData.fileUri, fileData.fileUri, `${label}: fileUri`);
      if (fileData.mimeType) {
        assert.equal(file.fileData.mimeType, fileData.mimeType, `${label}: mimeType`);
      }
    }
  }
});
