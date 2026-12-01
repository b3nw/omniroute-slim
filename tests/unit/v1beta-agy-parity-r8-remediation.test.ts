// /v1beta (agy / @google/genai) parity — Round 8 review remediation regressions:
//   - R8-P2-1: a non-image `fileData` part reaches the pipeline as an internal
//     `{ type: "file_url" }` block. Gemini / Antigravity / gemini-cli keep round-tripping
//     it as `fileData` verbatim, but no non-Gemini wire format accepts `file_url`: OpenAI
//     Chat gets `file` (data: URI) or a text fallback, OpenAI Responses gets `input_file`
//     (http(s) / data:) or `input_text`, Claude gets `document` / `image` / text, and
//     Cursor / Kiro carry the reference as text — on every role, with zero metadata leak
//     and without ever dropping a `file_url`-only message.
//   - R8-P2-2: one shared model-aware helper adapts the client's `thinkingConfig` to
//     the resolved target for direct Gemini, Antigravity and gemini-cli alike: Gemini 3+
//     keeps `thinkingLevel`, budget-only models (Gemini 2.5, 2.0-flash-thinking) get a
//     capped `thinkingBudget` derived from the level, and non-thinking models (Gemini
//     1.x, 2.0, Gemma 4) get no `thinkingConfig` at all — even with `reasoning_effort`.
//   - R8-P2-3: a per-part `thoughtSignature` on assistant `inlineData` / `fileData`
//     (Gemini 3 image editing) survives ingress on that exact media block and is restored
//     onto the same part on Gemini-family egress (including the Antigravity executor),
//     independently of the thought and functionCall signatures, while every non-Gemini
//     egress carries none of it.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-v1beta-agy-r8-"));

const { convertGeminiToInternal } =
  await import("../../src/app/api/v1beta/models/[...path]/convertGeminiToInternal.ts");
const { translateChatRequestToGeminiCli, parseContentParts } =
  await import("../../open-sse/translator/request/geminiCli.ts");
const { translateRequest } = await import("../../open-sse/translator/index.ts");
const { FORMATS } = await import("../../open-sse/translator/formats.ts");
const openaiHelper = await import("../../open-sse/translator/helpers/openaiHelper.ts");
const internalMeta = await import("../../open-sse/translator/helpers/internalContentMetadata.ts");
const { convertOpenAIContentToParts } =
  await import("../../open-sse/translator/helpers/geminiHelper.ts");
const { openaiToClaudeRequestForAntigravity } =
  await import("../../open-sse/translator/request/openai-to-claude.ts");
const { AntigravityExecutor } = await import("../../open-sse/executors/antigravity.ts");
const { readGeminiCliThinkingHint } =
  await import("../../open-sse/translator/request/geminiCli/v1betaParity.ts");
const { resolveV1betaThinkingConfig } =
  await import("../../open-sse/translator/request/openai-to-gemini/v1betaParity.ts");

// The shared thinking helper is new in this round; a missing module fails only its tests.
let thinking: Record<string, unknown> = {};
try {
  thinking = await import("../../open-sse/translator/helpers/geminiThinkingAdaptation.ts");
} catch {
  thinking = {};
}

// Loosely-typed view of translated payloads for deep assertions.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>;
type Fn = (...args: unknown[]) => unknown;

/** Resolve an export lazily so a missing one fails the individual test, not the file. */
function exported(mod: Record<string, unknown>, name: string): Fn {
  const fn = mod[name];
  assert.equal(typeof fn, "function", `exports ${name}`);
  return fn as Fn;
}

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

const DATA = "QUJDRA==";
const LEAKED_KEYS = new Set([
  "mime_type",
  "mimeType",
  "thoughtSignature",
  "thought_signature",
  "reasoning_signature",
]);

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

/** Every nested object in `payload` matching `predicate` (depth-first). */
function collect(payload: unknown, predicate: (node: Json) => boolean, out: Json[] = []): Json[] {
  if (Array.isArray(payload)) payload.forEach((item) => collect(item, predicate, out));
  else if (payload && typeof payload === "object") {
    if (predicate(payload as Json)) out.push(payload as Json);
    for (const value of Object.values(payload)) collect(value, predicate, out);
  }
  return out;
}

const typedFileUrl = (payload: unknown): Json[] => collect(payload, (n) => n.type === "file_url");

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

const user = (...parts: Json[]): Json => ({ role: "user", parts });
const fallback = (url: string, mime?: string) =>
  mime ? `[Attached file (${mime}): ${url}]` : `[Attached file: ${url}]`;

const PDF_URL = "https://example.com/doc.pdf";
const GS_URL = "gs://bucket/doc.pdf";
const FILES_URL = "files/abc123";
const PDF_DATA_URI = `data:application/pdf;base64,${DATA}`;
const PDF_BLOCK = (url: string, extra: Json = {}): Json => ({
  type: "file_url",
  file_url: { url },
  mime_type: "application/pdf",
  thought_signature: "sig_leak",
  ...extra,
});

/** A native body whose user AND model turns carry a non-image fileData part. */
function fileBody(uri: string, mime = "application/pdf"): Json {
  const part = { fileData: { mimeType: mime, fileUri: uri } };
  return {
    contents: [
      user({ text: "read this" }, part),
      {
        role: "model",
        parts: [
          { text: "reading" },
          structuredClone(part),
          { functionCall: { name: "lookup", args: {} }, thoughtSignature: "sig_fn" },
        ],
      },
      user({ functionResponse: { name: "lookup", response: { ok: 1 } } }),
      { role: "model", parts: [structuredClone(part)] },
      user({ text: "and now?" }),
    ],
    tools: [{ functionDeclarations: [{ name: "lookup", parameters: { type: "object" } }] }],
  };
}

// ---------------------------------------------------------------------------
// R8-P2-1: shared file_url helper
// ---------------------------------------------------------------------------

test("R8-P2-1 shared helper: reads url + mime before stripping and formats the fallback", () => {
  const read = exported(internalMeta, "readFileUrlBlock");
  const format = exported(internalMeta, "formatFileUrlFallback");
  assert.deepEqual(read(PDF_BLOCK(PDF_URL)), { url: PDF_URL, mime: "application/pdf" });
  assert.deepEqual(read({ type: "file_url", file_url: { url: GS_URL }, mimeType: "text/csv" }), {
    url: GS_URL,
    mime: "text/csv",
  });
  assert.deepEqual(
    read({ type: "file_url", file_url: { url: FILES_URL, mime_type: "application/pdf" } }),
    { url: FILES_URL, mime: "application/pdf" }
  );
  assert.deepEqual(read({ type: "file_url", file_url: PDF_URL }), { url: PDF_URL });
  assert.equal(read({ type: "image_url", image_url: { url: PDF_URL } }), null);
  assert.equal(format(PDF_URL, "application/pdf"), fallback(PDF_URL, "application/pdf"));
  assert.equal(format(GS_URL), fallback(GS_URL));
  assert.equal(format(""), "[Attached file]");
});

// ---------------------------------------------------------------------------
// R8-P2-1: OpenAI Chat Completions egress
// ---------------------------------------------------------------------------

test("R8-P2-1 OpenAI Chat: file_url is no longer a valid content / message type", () => {
  assert.equal(openaiHelper.VALID_OPENAI_CONTENT_TYPES.includes("file_url"), false);
  assert.equal(openaiHelper.VALID_OPENAI_MESSAGE_TYPES.includes("file_url"), false);
});

for (const uri of [PDF_URL, GS_URL, FILES_URL]) {
  test(`R8-P2-1 OpenAI Chat egress (${uri}): text fallback on every role, zero file_url`, () => {
    const body = ingress(fileBody(uri));
    const out = egress(FORMATS.OPENAI, "gpt-4o", body);
    assert.deepEqual(typedFileUrl(out), [], "no file_url block leaves the translator");
    assert.deepEqual(findLeakedInternalKeys(out), []);
    const text = fallback(uri, "application/pdf");
    const userMsg = (out.messages as Json[]).find((m) => m.role === "user") as Json;
    assert.deepEqual(userMsg.content, [
      { type: "text", text: "read this" },
      { type: "text", text },
    ]);
    const toolTurn = (out.messages as Json[]).find((m) => m.role === "assistant" && m.tool_calls);
    assert.deepEqual(toolTurn?.content, [
      { type: "text", text: "reading" },
      { type: "text", text },
    ]);
    // A file_url-only assistant turn is never dropped.
    const lastAssistant = (out.messages as Json[]).findLast((m) => m.role === "assistant");
    assert.deepEqual(lastAssistant?.content, [{ type: "text", text }]);
  });
}

test("R8-P2-1 filterToOpenAIFormat converts file_url on user, assistant+tool_calls and tool roles", () => {
  const userBlocks = [PDF_BLOCK(PDF_DATA_URI, { cache_control: { type: "ephemeral" } })];
  const assistantBlocks = [{ type: "text", text: "see" }, PDF_BLOCK(GS_URL)];
  const toolBlocks = [PDF_BLOCK(PDF_URL), PDF_BLOCK(PDF_DATA_URI)];
  const snapshot = structuredClone({ userBlocks, assistantBlocks, toolBlocks });
  const make = (): Json => ({
    messages: [
      { role: "system", content: [{ type: "file_url", file_url: { url: FILES_URL } }] },
      { role: "user", content: userBlocks },
      {
        role: "assistant",
        content: assistantBlocks,
        tool_calls: [{ id: "c1", type: "function", function: { name: "f", arguments: "{}" } }],
      },
      { role: "tool", tool_call_id: "c1", content: toolBlocks },
    ],
  });
  const out = openaiHelper.filterToOpenAIFormat(make()) as Json;
  assert.deepEqual(typedFileUrl(out), []);
  assert.deepEqual(findLeakedInternalKeys(out), []);
  assert.deepEqual(out.messages[0].content, [{ type: "text", text: fallback(FILES_URL) }]);
  assert.deepEqual(out.messages[1].content, [{ type: "file", file: { file_data: PDF_DATA_URI } }]);
  assert.deepEqual(out.messages[2].content, [
    { type: "text", text: "see" },
    { type: "text", text: fallback(GS_URL, "application/pdf") },
  ]);
  // Tool turns carry only text, so even a data: URI stays a text reference (R13-P2-1);
  // the user turn above still gets a real `file` part.
  assert.deepEqual(out.messages[3].content, [
    { type: "text", text: fallback(PDF_URL, "application/pdf") },
    { type: "text", text: "[Attached file (application/pdf)]" },
  ]);
  assert.deepEqual({ userBlocks, assistantBlocks, toolBlocks }, snapshot, "input not mutated");

  const kept = openaiHelper.filterToOpenAIFormat(make(), { preserveCacheControl: true }) as Json;
  assert.deepEqual(kept.messages[1].content, [
    { type: "file", file: { file_data: PDF_DATA_URI }, cache_control: { type: "ephemeral" } },
  ]);
});

// ---------------------------------------------------------------------------
// R8-P2-1: OpenAI Responses egress
// ---------------------------------------------------------------------------

test("R8-P2-1 Responses: input_file for http(s)/data:, input_text for gs:// / files/, output_text on assistant", () => {
  const out = egress(FORMATS.OPENAI_RESPONSES, "gpt-4o", {
    model: "x",
    messages: [
      {
        role: "user",
        content: [PDF_BLOCK(PDF_URL), PDF_BLOCK(PDF_DATA_URI), PDF_BLOCK(GS_URL)],
      },
      {
        role: "assistant",
        content: [PDF_BLOCK(FILES_URL)],
        tool_calls: [{ id: "c1", type: "function", function: { name: "f", arguments: "{}" } }],
      },
      { role: "tool", tool_call_id: "c1", content: [PDF_BLOCK(PDF_URL), PDF_BLOCK(FILES_URL)] },
    ],
  });
  assert.deepEqual(typedFileUrl(out), []);
  assert.deepEqual(findLeakedInternalKeys(out), []);
  const items = out.input as Json[];
  const userItem = items.find((i) => i.role === "user") as Json;
  assert.deepEqual(userItem.content, [
    { type: "input_file", file_url: PDF_URL },
    { type: "input_file", file_data: PDF_DATA_URI },
    { type: "input_text", text: fallback(GS_URL, "application/pdf") },
  ]);
  const assistantItem = items.find((i) => i.role === "assistant") as Json;
  assert.deepEqual(assistantItem.content, [
    { type: "output_text", text: fallback(FILES_URL, "application/pdf") },
  ]);
  const toolItem = items.find((i) => i.type === "function_call_output") as Json;
  assert.deepEqual(toolItem.output, [
    { type: "input_file", file_url: PDF_URL },
    { type: "input_text", text: fallback(FILES_URL, "application/pdf") },
  ]);
});

// ---------------------------------------------------------------------------
// R8-P2-1: Anthropic Claude egress
// ---------------------------------------------------------------------------

test("R8-P2-1 Claude user file_url: document / image / text, never file_url", () => {
  const out = egress(FORMATS.CLAUDE, "claude-sonnet-4-5", {
    model: "x",
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: "docs" },
          PDF_BLOCK(PDF_DATA_URI),
          PDF_BLOCK(`data:IMAGE/PNG;base64,${DATA}`, { mime_type: "IMAGE/PNG" }),
          PDF_BLOCK(PDF_URL),
          PDF_BLOCK("https://example.com/notes.txt", { mime_type: "text/plain" }),
          PDF_BLOCK(GS_URL),
          { type: "file_url", file_url: { url: FILES_URL } },
        ],
      },
    ],
  });
  assert.deepEqual(typedFileUrl(out), []);
  assert.deepEqual(findLeakedInternalKeys(out), []);
  assert.deepEqual(out.messages[0].content, [
    { type: "text", text: "docs" },
    { type: "document", source: { type: "base64", media_type: "application/pdf", data: DATA } },
    { type: "image", source: { type: "base64", media_type: "image/png", data: DATA } },
    { type: "document", source: { type: "url", url: PDF_URL } },
    { type: "text", text: fallback("https://example.com/notes.txt", "text/plain") },
    { type: "text", text: fallback(GS_URL, "application/pdf") },
    { type: "text", text: fallback(FILES_URL) },
  ]);
});

test("R8-P2-1 Claude assistant file_url degrades to text; a file_url-only turn is kept", () => {
  const out = egress(FORMATS.CLAUDE, "claude-sonnet-4-5", ingress(fileBody(GS_URL)));
  assert.deepEqual(typedFileUrl(out), []);
  assert.deepEqual(findLeakedInternalKeys(out), []);
  const text = fallback(GS_URL, "application/pdf");
  const assistants = (out.messages as Json[]).filter((m) => m.role === "assistant");
  assert.ok(
    assistants[0].content.some((b: Json) => b.type === "text" && b.text === text),
    "tool-call assistant turn keeps the file reference"
  );
  assert.ok(
    assistants.at(-1).content.some((b: Json) => b.type === "text" && b.text === text),
    "file_url-only assistant turn is not dropped"
  );
});

// ---------------------------------------------------------------------------
// R8-P2-1: Cursor and Kiro egress
// ---------------------------------------------------------------------------

test("R8-P2-1 Cursor: file_url-only user / assistant / tool content carries the text fallback", () => {
  const out = egress(FORMATS.CURSOR, "claude-4-sonnet", {
    model: "x",
    messages: [
      { role: "system", content: [PDF_BLOCK(FILES_URL)] },
      { role: "user", content: [PDF_BLOCK(PDF_URL)] },
      {
        role: "assistant",
        content: [PDF_BLOCK(GS_URL)],
        tool_calls: [{ id: "c1", type: "function", function: { name: "f", arguments: "{}" } }],
      },
      { role: "tool", tool_call_id: "c1", content: [PDF_BLOCK(GS_URL)] },
      { role: "user", content: [{ type: "text", text: "and" }, PDF_BLOCK(GS_URL)] },
    ],
  });
  assert.deepEqual(typedFileUrl(out), []);
  const json = JSON.stringify(out);
  for (const leaked of ["sig_leak", "mime_type", "thought_signature"]) {
    assert.equal(json.includes(leaked), false, `cursor leaks ${leaked}`);
  }
  const messages = out.messages as Json[];
  assert.match(messages[0].content, /\[Attached file \(application\/pdf\): files\/abc123\]/);
  assert.deepEqual(messages[1], { role: "user", content: fallback(PDF_URL, "application/pdf") });
  assert.equal(messages[2].content, fallback(GS_URL, "application/pdf"));
  const toolResult = messages.find((m) => String(m.content).includes("<tool_result>")) as Json;
  assert.ok(toolResult.content.includes(fallback(GS_URL, "application/pdf")));
  assert.equal(messages.at(-1)?.content, `and\n${fallback(GS_URL, "application/pdf")}`);
});

test("R8-P2-1 Kiro: file_url-only user turn and tool results carry the text fallback", () => {
  const out = egress(FORMATS.KIRO, "claude-sonnet-4.5", {
    model: "x",
    messages: [
      { role: "user", content: [PDF_BLOCK(PDF_URL)] },
      {
        role: "assistant",
        content: "calling",
        tool_calls: [{ id: "c1", type: "function", function: { name: "f", arguments: "{}" } }],
      },
      { role: "tool", tool_call_id: "c1", content: [PDF_BLOCK(GS_URL)] },
      { role: "user", content: [PDF_BLOCK(FILES_URL)] },
    ],
  });
  const json = JSON.stringify(out);
  for (const leaked of ['"file_url"', "sig_leak", "mime_type", "thought_signature"]) {
    assert.equal(json.includes(leaked), false, `kiro leaks ${leaked}`);
  }
  const state = out.conversationState as Json;
  const firstUser = state.history.find((h: Json) => h.userInputMessage)?.userInputMessage;
  assert.ok(firstUser.content.includes(fallback(PDF_URL, "application/pdf")), "user turn kept");
  const toolResult = collect(state, (n) => Array.isArray(n.toolResults))[0].toolResults[0];
  assert.equal(toolResult.content[0].text, fallback(GS_URL, "application/pdf"));
  assert.ok(
    state.currentMessage.userInputMessage.content.includes(fallback(FILES_URL, "application/pdf"))
  );
});

test("R8-P2-1 Kiro serializeToolResultContent: file_url fallback, metadata-free JSON for others", async () => {
  const { serializeToolResultContent } =
    await import("../../open-sse/translator/request/openai-to-kiro/messageHelpers.ts");
  assert.equal(
    serializeToolResultContent([{ type: "text", text: "r" }, PDF_BLOCK(PDF_URL)]),
    `r\n${fallback(PDF_URL, "application/pdf")}`
  );
  const other = serializeToolResultContent([
    { type: "file", file: { file_data: PDF_DATA_URI }, mime_type: "application/pdf" },
  ]);
  assert.equal(other.includes("mime_type"), false);
});

// ---------------------------------------------------------------------------
// R8-P2-1: Gemini-family egress keeps fileData verbatim (controls)
// ---------------------------------------------------------------------------

for (const uri of [PDF_URL, GS_URL, FILES_URL]) {
  test(`R8-P2-1 Gemini / Antigravity / gemini-cli keep fileData verbatim (${uri})`, () => {
    const body = ingress(fileBody(uri));
    const expected = { fileData: { mimeType: "application/pdf", fileUri: uri } };
    const has = (payload: unknown) =>
      collect(payload, (n) => n.fileData?.fileUri === uri).map((n) => ({ fileData: n.fileData }));
    for (const [label, payload] of [
      ["gemini", egress(FORMATS.GEMINI, "gemini-2.5-pro", body)],
      ["antigravity", egress(FORMATS.ANTIGRAVITY, "gemini-3.1-pro", body)],
      ["gemini-cli", cli("gemini-2.5-pro", body)],
    ] as Array<[string, Json]>) {
      assert.ok(has(payload).length >= 2, `${label}: user + model fileData`);
      for (const part of has(payload)) assert.deepEqual(part, expected, label);
      assert.deepEqual(typedFileUrl(payload), [], `${label}: no internal file_url block`);
    }
  });
}

// ---------------------------------------------------------------------------
// R8-P2-2: shared model-aware thinking adaptation
// ---------------------------------------------------------------------------

function thinkingBody(thinkingConfig: Json, model: string): Json {
  return ingress({ contents: [user({ text: "hi" })], generationConfig: { thinkingConfig } }, model);
}

/** thinkingConfig on direct Gemini, Antigravity and gemini-cli for the same request. */
function thinkingOnAllTargets(model: string, thinkingConfig: Json): Record<string, unknown> {
  const body = thinkingBody(thinkingConfig, `gemini/${model}`);
  return {
    gemini: egress(FORMATS.GEMINI, model, body).generationConfig.thinkingConfig,
    antigravity: egress(FORMATS.ANTIGRAVITY, model, body).request.generationConfig.thinkingConfig,
    "gemini-cli": cli(model, body).generationConfig.thinkingConfig,
  };
}

function assertThinkingEverywhere(model: string, thinkingConfig: Json, expected: unknown): void {
  for (const [target, actual] of Object.entries(thinkingOnAllTargets(model, thinkingConfig))) {
    assert.deepEqual(actual, expected, `${model} on ${target} (${JSON.stringify(thinkingConfig)})`);
  }
}

test("R8-P2-2 shared helper is exported and classifies Gemini thinking controls", () => {
  const classify = exported(thinking, "classifyGeminiThinkingModel");
  const normalize = exported(thinking, "normalizeGeminiModelId");
  exported(thinking, "adaptGeminiThinkingHint");
  exported(thinking, "isNonThinkingGeminiModel");
  assert.equal(normalize("gemini/gemini-2.5-pro:thinking"), "gemini-2.5-pro");
  assert.equal(normalize("models/gemini-3.1-pro"), "gemini-3.1-pro");
  const table: Record<string, string> = {
    "gemini-2.5-pro": "budget",
    "gemini-2.5-flash-lite": "budget",
    "gemini-2.0-flash-thinking-exp": "budget",
    "gemini-2.0-flash": "none",
    "gemini-1.5-pro": "none",
    "gemini-1.0-pro": "none",
    "gemma-4-31b-it": "none",
    "gemini-3-flash": "level",
    "gemini-3.8-flash": "level",
    "gemini-4-hydrogen": "level",
    "antigravity/gemini-4.1-pro": "level",
    "claude-sonnet-4-5": "unknown",
  };
  for (const [model, kind] of Object.entries(table)) assert.equal(classify(model), kind, model);
});

test("R8-P2-2 Gemini 2.5 targets get a capped thinkingBudget instead of thinkingLevel", () => {
  const cases: Array<[string, Json, Json]> = [
    ["gemini-2.5-pro", { thinkingLevel: "HIGH", includeThoughts: true }, { b: 32768, i: true }],
    ["gemini-2.5-flash", { thinkingLevel: "HIGH", includeThoughts: true }, { b: 24576, i: true }],
    ["gemini-2.5-flash-lite", { thinkingLevel: "high" }, { b: 24576, i: true }],
    ["gemini-2.5-pro", { thinkingLevel: "LOW" }, { b: 1024, i: true }],
    ["gemini-2.5-flash", { thinkingLevel: "MINIMAL" }, { b: 1024, i: true }],
    ["gemini-2.5-pro", { thinkingLevel: "MEDIUM" }, { b: 24576, i: true }],
    ["gemini-2.5-flash", { thinkingLevel: "medium" }, { b: 8192, i: true }],
    ["gemini-2.5-pro", { thinkingLevel: "HIGH", includeThoughts: false }, { b: 32768, i: false }],
    ["gemini-2.5-flash", { thinkingLevel: "NONE" }, { b: 0, i: false }],
    ["gemini-2.5-pro", { thinkingLevel: "HIGH", thinkingBudget: 2048 }, { b: 2048, i: true }],
    ["gemini-2.0-flash-thinking-exp", { thinkingLevel: "HIGH" }, { b: 32768, i: true }],
  ];
  for (const [model, config, { b, i }] of cases) {
    assertThinkingEverywhere(model, config, { thinkingBudget: b, includeThoughts: i });
  }
  // Flash-Lite drops a zero budget (AI Studio 400s on it).
  assertThinkingEverywhere(
    "gemini-2.5-flash-lite",
    { thinkingLevel: "NONE" },
    {
      includeThoughts: false,
    }
  );
});

test("R8-P2-2 non-thinking Gemini / Gemma targets get no thinkingConfig, even with reasoning_effort", () => {
  for (const model of ["gemini-2.0-flash", "gemini-2.0-flash-lite", "gemini-1.5-pro"]) {
    const body = thinkingBody({ thinkingLevel: "HIGH", includeThoughts: true }, model);
    assert.equal(body.reasoning_effort, "high", "ingress keeps the portable effort");
    assertThinkingEverywhere(model, { thinkingLevel: "HIGH", includeThoughts: true }, undefined);
    assertThinkingEverywhere(model, { thinkingBudget: 4096 }, undefined);
  }
  assertThinkingEverywhere("gemma-4-31b-it", { thinkingLevel: "HIGH" }, undefined);
});

test("R8-P2-2 Gemini 3+ / 4+ targets keep the native thinkingLevel without a budget", () => {
  for (const model of [
    "gemini-3.8-flash",
    "gemini-3.1-pro",
    "gemini-3-flash",
    "gemini-3-pro-preview",
    "gemini-4-carbon",
    "gemini-4-argon",
    "gemini-4-hydrogen",
  ]) {
    assertThinkingEverywhere(
      model,
      { thinkingLevel: "HIGH", includeThoughts: true },
      {
        thinkingLevel: "HIGH",
        includeThoughts: true,
      }
    );
  }
  assertThinkingEverywhere(
    "gemini-3.1-pro",
    { thinkingLevel: "MINIMAL" },
    {
      thinkingLevel: "LOW",
      includeThoughts: true,
    }
  );
});

test("R8-P2-2 direct Gemini and gemini-cli resolve through the same helper (prefixes, :thinking)", () => {
  const adapt = exported(thinking, "adaptGeminiThinkingHint");
  const hint = { thinkingLevel: "HIGH", includeThoughts: true };
  const body = { _omnirouteGeminiThinkingConfig: hint };
  for (const model of [
    "gemini/gemini-2.5-pro",
    "models/gemini-2.5-flash",
    "gemini-cli/gemini-2.5-pro:thinking",
    "antigravity/gemini-2.0-flash",
    "gemini-3.1-pro",
  ]) {
    const shared = adapt(model, hint) ?? undefined;
    assert.deepEqual(resolveV1betaThinkingConfig(model, body) ?? undefined, shared, model);
    assert.deepEqual(readGeminiCliThinkingHint(body, model), shared, model);
  }
  assert.deepEqual(adapt("gemini/gemini-2.5-pro", hint), {
    thinkingBudget: 32768,
    includeThoughts: true,
  });
});

test("R8-P2-2 controls: includeThoughts-only and no-hint paths are unchanged", () => {
  assertThinkingEverywhere(
    "gemini-2.5-pro",
    { includeThoughts: false },
    {
      includeThoughts: false,
    }
  );
  const noHint = egress(FORMATS.GEMINI, "gemini-2.5-pro", {
    messages: [{ role: "user", content: "hi" }],
    reasoning_effort: "low",
  });
  assert.equal(noHint.generationConfig.thinkingConfig.thinkingBudget, 1024);
  const thinkingModel = egress(FORMATS.GEMINI, "gemini-2.0-flash-thinking", {
    messages: [{ role: "user", content: "hi" }],
    reasoning_effort: "high",
  });
  assert.equal(thinkingModel.generationConfig.thinkingConfig.thinkingBudget, 32768);
});

// ---------------------------------------------------------------------------
// R8-P2-3: per-part thoughtSignature on assistant media parts
// ---------------------------------------------------------------------------

const IMG_1 = { inlineData: { mimeType: "image/png", data: DATA } };
const IMG_2 = { inlineData: { mimeType: "image/jpeg", data: "QkJCQg==" } };
const SIGNED_FILE = { fileData: { mimeType: "application/pdf", fileUri: PDF_URL } };

/** Gemini 3 image-editing history: thought + two signed images + signed file + signed call. */
function signedMediaBody(): Json {
  return {
    contents: [
      user({ text: "draw a cat" }),
      {
        role: "model",
        parts: [
          { text: "planning", thought: true, thoughtSignature: "sig_thought" },
          { ...IMG_1, thoughtSignature: "sig_img_1" },
          { ...IMG_2, thought_signature: "sig_img_2" },
          { ...SIGNED_FILE, thoughtSignature: "sig_file_1" },
          { functionCall: { name: "lookup", args: {} }, thoughtSignature: "sig_fn_1" },
        ],
      },
      user({ functionResponse: { name: "lookup", response: { ok: 1 } } }),
      { role: "model", parts: [{ ...IMG_1, thoughtSignature: "sig_img_3" }] },
      user({ text: "make it blue" }),
    ],
    tools: [{ functionDeclarations: [{ name: "lookup", parameters: { type: "object" } }] }],
  };
}

const SIGS = ["sig_img_1", "sig_img_2", "sig_file_1", "sig_img_3"];

test("R8-P2-3 ingress: each media block keeps its own signature, thought + call signatures intact", () => {
  const out = ingress(signedMediaBody());
  const assistant = (out.messages as Json[]).find((m) => m.role === "assistant") as Json;
  assert.equal(assistant.reasoning_content, "planning");
  assert.equal(assistant.reasoning_signature, "sig_thought");
  assert.equal(assistant.tool_calls[0].thoughtSignature, "sig_fn_1");
  assert.deepEqual(
    (assistant.content as Json[]).map((b) => b.thought_signature),
    ["sig_img_1", "sig_img_2", "sig_file_1"]
  );
  const last = (out.messages as Json[]).findLast((m) => m.role === "assistant") as Json;
  assert.equal(last.content[0].thought_signature, "sig_img_3");
  assert.equal(last.reasoning_signature, undefined, "a media signature is not a turn signature");
});

test("R8-P2-3 ingress controls: standalone signature still signs the following functionCall", () => {
  const out = ingress({
    contents: [
      user({ text: "q" }),
      {
        role: "model",
        parts: [{ thoughtSignature: "sig_pending" }, { functionCall: { name: "f", args: {} } }],
      },
    ],
  });
  assert.equal(out.messages[1].tool_calls[0].thoughtSignature, "sig_pending");
  const unsigned = ingress({ contents: [{ role: "model", parts: [IMG_1] }] });
  assert.equal("thought_signature" in unsigned.messages[0].content[0], false);
});

/** Every part of every model turn in a Gemini-shaped `contents` array, in order. */
function signedModelParts(contents: Json[]): Json[] {
  return contents.flatMap((c) => (c.role === "model" ? (c.parts as Json[]) : []));
}

/**
 * Direct Gemini / Antigravity resolve functionCall signatures through the signature
 * store (cache mode decides whether the client's is trusted), so `call` is only
 * asserted where the client signature is forwarded verbatim (gemini-cli).
 */
function assertGeminiSignatures(
  contents: Json[],
  label: string,
  { thought = true, call = false }: { thought?: boolean; call?: boolean } = {}
): void {
  const parts = signedModelParts(contents);
  const media = parts.filter((p) => p.inlineData || p.fileData);
  assert.deepEqual(
    media.map((p) => [p.inlineData?.mimeType ?? p.fileData?.fileUri, p.thoughtSignature]),
    [
      ["image/png", "sig_img_1"],
      ["image/jpeg", "sig_img_2"],
      [PDF_URL, "sig_file_1"],
      ["image/png", "sig_img_3"],
    ],
    `${label}: every media part keeps its own signature`
  );
  for (const part of media) {
    assert.notEqual(part.thoughtSignature, "sig_thought", `${label}: no turn signature on media`);
  }
  if (call) {
    const fn = parts.find((p) => p.functionCall) as Json;
    assert.equal(fn.thoughtSignature, "sig_fn_1", `${label}: functionCall signature`);
  }
  if (thought) {
    const thoughtPart = parts.find((p) => p.thought === true) as Json;
    assert.equal(thoughtPart?.thoughtSignature, "sig_thought", `${label}: thought signature`);
  }
}

test("R8-P2-3 Gemini egress restores per-part signatures on inlineData / fileData / thought", () => {
  const body = ingress(signedMediaBody());
  assertGeminiSignatures(
    egress(FORMATS.GEMINI, "gemini-3-pro-image-preview", body).contents,
    "gemini"
  );
});

test("R8-P2-3 Antigravity translator + executor keep signed media parts", async () => {
  const envelope = egress(FORMATS.ANTIGRAVITY, "gemini-3.1-pro", ingress(signedMediaBody()));
  assertGeminiSignatures(envelope.request.contents, "antigravity translator");
  const executor = new AntigravityExecutor();
  const out = (await executor.transformRequest("antigravity/gemini-3.1-pro", envelope, true, {
    projectId: "p",
  })) as Json;
  // The executor drops thought parts on Gemini; signed media must survive it.
  assertGeminiSignatures(out.request.contents, "antigravity executor", { thought: false });
});

test("R8-P2-3 gemini-cli egress restores per-part signatures on media and the signed thought", () => {
  const contents = cli("gemini-3.1-pro", ingress(signedMediaBody())).contents;
  assertGeminiSignatures(contents, "gemini-cli", { call: true });
});

test("R8-P2-3 convertOpenAIContentToParts signs every media branch it rebuilds", () => {
  const items: Json[] = [
    { type: "input_audio", input_audio: { data: DATA, format: "wav" } },
    { type: "audio_url", audio_url: { url: `data:audio/wav;base64,${DATA}` } },
    { inlineData: { mimeType: "image/png", data: DATA } },
    { inline_data: { mime_type: "image/png", data: DATA } },
    { fileData: { mimeType: "application/pdf", fileUri: GS_URL } },
    { file_data: { mime_type: "application/pdf", file_uri: FILES_URL } },
    { type: "image", source: { type: "base64", media_type: "image/png", data: DATA } },
    { type: "file", file: { file_data: PDF_DATA_URI } },
    { type: "image_url", image_url: { url: `data:image/png;base64,${DATA}` } },
    { type: "image_url", image_url: { url: "https://example.com/a.png" } },
    { type: "file_url", file_url: { url: PDF_URL }, mime_type: "application/pdf" },
  ];
  for (const [i, item] of items.entries()) {
    const key = i % 2 === 0 ? "thought_signature" : "thoughtSignature";
    const signed = convertOpenAIContentToParts([{ ...item, [key]: `S${i}` }]) as Json[];
    assert.equal(signed.length, 1, JSON.stringify(item));
    assert.ok(signed[0].inlineData || signed[0].fileData, JSON.stringify(item));
    assert.equal(signed[0].thoughtSignature, `S${i}`, JSON.stringify(item));
    const plain = convertOpenAIContentToParts([item]) as Json[];
    assert.equal("thoughtSignature" in plain[0], false, "no signature invented");
  }
});

test("R8-P2-3 gemini-cli parseContentParts signs every media branch it rebuilds", () => {
  const items: Json[] = [
    { type: "image_url", image_url: { url: `data:image/png;base64,${DATA}` } },
    { type: "file_url", file_url: { url: GS_URL }, mime_type: "application/pdf" },
    { type: "file", file: { file_data: PDF_DATA_URI } },
    { type: "input_audio", input_audio: { data: DATA, format: "wav" } },
    { inlineData: { mimeType: "image/png", data: DATA } },
    { fileData: { mimeType: "application/pdf", fileUri: FILES_URL } },
  ];
  for (const [i, item] of items.entries()) {
    const key = i % 2 === 0 ? "thoughtSignature" : "thought_signature";
    const signed = parseContentParts([{ ...item, [key]: `C${i}` }]) as Json[];
    assert.equal(signed.length, 1, JSON.stringify(item));
    assert.equal(signed[0].thoughtSignature, `C${i}`, JSON.stringify(item));
    assert.equal("thoughtSignature" in (parseContentParts([item]) as Json[])[0], false);
  }
});

test("R8-P2-3 non-Gemini egress carries zero media / thought signatures", () => {
  const body = ingress(signedMediaBody());
  const targets: Array<[string, Json]> = [
    ["openai", egress(FORMATS.OPENAI, "gpt-4o", body)],
    ["responses", egress(FORMATS.OPENAI_RESPONSES, "gpt-4o", body)],
    ["claude", egress(FORMATS.CLAUDE, "claude-sonnet-4-5", body)],
    [
      "antigravity-claude (claude shape)",
      openaiToClaudeRequestForAntigravity(
        "claude-sonnet-4-5",
        structuredClone(body),
        false
      ) as Json,
    ],
    ["cursor", egress(FORMATS.CURSOR, "claude-4-sonnet", body)],
    ["kiro", egress(FORMATS.KIRO, "claude-sonnet-4.5", body)],
  ];
  for (const [label, out] of targets) {
    assert.deepEqual(findLeakedInternalKeys(out), [], `${label}: leaked keys`);
    const json = JSON.stringify(out);
    for (const sig of [...SIGS, "sig_thought"]) {
      assert.equal(json.includes(sig), false, `${label} leaks ${sig}`);
    }
  }
});

test("R8-P2-3 Antigravity Claude (Gemini envelope) strips media signatures", () => {
  const envelope = egress(FORMATS.ANTIGRAVITY, "claude-sonnet-4-5", ingress(signedMediaBody()));
  const json = JSON.stringify(envelope);
  for (const sig of [...SIGS, "sig_thought"]) {
    assert.equal(json.includes(sig), false, `antigravity claude leaks ${sig}`);
  }
  const media = collect(envelope, (n) => n.inlineData || n.fileData);
  assert.ok(media.length >= 4, "media parts themselves survive");
});
