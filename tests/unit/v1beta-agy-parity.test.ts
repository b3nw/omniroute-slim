// /v1beta (agy / @google/genai) request-side parity:
//   - ingress: convertGeminiToInternal maps thinkingConfig / generationConfig /
//     response format / media / toolConfig / multi-turn thoughts, signatures and
//     functionResponse onto the OpenAI body AND the exact `_omnirouteGemini*` hints;
//   - egress: openai-to-gemini (Gemini + Cloud Code), geminiCli and the Antigravity
//     executor honor the hints while keeping every existing invariant;
//   - proxy policy (thinkingBudget modes, reasoning routing rules) overrides hints.
// The response side and the no-leak checks live in v1beta-agy-parity-response.test.ts.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-v1beta-agy-parity-"));

const { convertGeminiToInternal } =
  await import("../../src/app/api/v1beta/models/[...path]/convertGeminiToInternal.ts");
const { openaiToGeminiRequest, openaiToAntigravityRequest } =
  await import("../../open-sse/translator/request/openai-to-gemini.ts");
const { translateChatRequestToGeminiCli, parseContentParts } =
  await import("../../open-sse/translator/request/geminiCli.ts");
const { convertOpenAIContentToParts } =
  await import("../../open-sse/translator/helpers/geminiHelper.ts");
const { AntigravityExecutor } = await import("../../open-sse/executors/antigravity.ts");
const { applyThinkingBudget } = await import("../../open-sse/services/thinkingBudget.ts");
const { applyReasoningRuleDirective } = await import("../../src/lib/reasoningRouting/policy.ts");
const { normalizeThinkingConfig } = await import("../../open-sse/services/provider.ts");

// Loosely-typed view of translated payloads for deep assertions.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>;
const HINT = "_omnirouteGeminiThinkingConfig";
const user = (text: string) => ({ role: "user", parts: [{ text }] });

function ingress(body: Json, model = "antigravity/gemini-3-pro-preview"): Json {
  return convertGeminiToInternal(body as never, model, true) as Json;
}

function gemini(model: string, body: Json): Json {
  return openaiToGeminiRequest(model, body, false) as Json;
}

function cloudCode(model: string, body: Json): Json {
  return openaiToAntigravityRequest(model, body, true, { projectId: "p" }) as Json;
}

// ---------------------------------------------------------------------------
// Ingress: thinkingConfig dual channel
// ---------------------------------------------------------------------------

test("ingress: thinkingLevel → reasoning_effort + exact hint (camelCase)", () => {
  const out = ingress({
    contents: [user("hi")],
    generationConfig: { thinkingConfig: { thinkingLevel: "HIGH", includeThoughts: true } },
  });
  assert.equal(out.reasoning_effort, "high");
  assert.deepEqual(out[HINT], { thinkingLevel: "HIGH", includeThoughts: true });
  assert.equal(out.reasoning, undefined, "never emits body.reasoning");
  assert.equal(out.thinking, undefined);
});

test("ingress: snake_case thinking_config keys are read too", () => {
  const out = ingress({
    contents: [user("hi")],
    generation_config: {
      thinking_config: { thinking_level: "minimal", include_thoughts: false },
    },
  });
  assert.equal(out.reasoning_effort, "minimal");
  assert.deepEqual(out[HINT], { thinkingLevel: "minimal", includeThoughts: false });
});

test("ingress: every thinkingLevel maps to a portable effort", () => {
  for (const [level, effort] of [
    ["NONE", "none"],
    ["MINIMAL", "minimal"],
    ["low", "low"],
    ["Medium", "medium"],
    ["HIGH", "high"],
  ]) {
    const out = ingress({
      contents: [user("hi")],
      generationConfig: { thinkingConfig: { thinkingLevel: level } },
    });
    assert.equal(out.reasoning_effort, effort, level);
  }
});

test("ingress: thinkingBudget maps to none/low/medium/high and is kept exactly", () => {
  for (const [budget, effort] of [
    [0, "none"],
    [1, "low"],
    [2048, "low"],
    [2049, "medium"],
    [16384, "medium"],
    [16385, "high"],
  ] as const) {
    const out = ingress({
      contents: [user("hi")],
      generationConfig: { thinkingConfig: { thinking_budget: budget } },
    });
    assert.equal(out.reasoning_effort, effort, String(budget));
    assert.deepEqual(out[HINT], { thinkingBudget: budget });
  }
  const dynamic = ingress({
    contents: [user("hi")],
    generationConfig: { thinkingConfig: { thinkingBudget: -1 } },
  });
  assert.equal(dynamic.reasoning_effort, undefined, "-1 (dynamic) keeps the target default");
});

test("ingress: includeThoughts alone sets only the hint", () => {
  const out = ingress({
    contents: [user("hi")],
    generationConfig: { thinkingConfig: { includeThoughts: true } },
  });
  assert.equal(out.reasoning_effort, undefined);
  assert.deepEqual(out[HINT], { includeThoughts: true });
});

// ---------------------------------------------------------------------------
// Ingress: generationConfig fields, response format, system instruction
// ---------------------------------------------------------------------------

test("ingress: stopSequences/topK/candidateCount/seed/penalties", () => {
  const out = ingress({
    contents: [user("hi")],
    generationConfig: {
      maxOutputTokens: 512,
      temperature: 0.2,
      topP: 0.8,
      topK: 32,
      stopSequences: ["END", ""],
      candidateCount: 2,
      seed: 7,
      presencePenalty: 0.5,
      frequencyPenalty: -0.5,
    },
  });
  assert.equal(out.max_tokens, 512);
  assert.equal(out.temperature, 0.2);
  assert.equal(out.top_p, 0.8);
  assert.deepEqual(out.stop, ["END"]);
  assert.equal(out.n, 2);
  assert.equal(out.seed, 7);
  assert.equal(out.presence_penalty, 0.5);
  assert.equal(out.frequency_penalty, -0.5);
  assert.deepEqual(out._omnirouteGeminiGenerationConfig, { topK: 32 });
  assert.equal("top_k" in out, false, "topK never travels as bare top_k");
});

test("ingress: responseJsonSchema → json_schema response_format + verbatim hint", () => {
  const schema = {
    type: "object",
    $defs: { item: { type: "string" } },
    properties: { a: { anyOf: [{ $ref: "#/$defs/item" }, { type: "null" }] } },
    additionalProperties: false,
  };
  const out = ingress({
    contents: [user("hi")],
    generationConfig: { responseMimeType: "application/json", responseJsonSchema: schema },
  });
  assert.deepEqual(out.response_format, {
    type: "json_schema",
    json_schema: { name: "response", schema },
  });
  assert.deepEqual(out._omnirouteGeminiResponseFormat, {
    responseMimeType: "application/json",
    responseJsonSchema: schema,
  });
});

test("ingress: responseSchema (OpenAPI types) and mime-only formats", () => {
  const out = ingress({
    contents: [user("hi")],
    generationConfig: {
      responseMimeType: "application/json",
      responseSchema: { type: "OBJECT", properties: { n: { type: "INTEGER" } } },
    },
  });
  assert.deepEqual(out.response_format.json_schema.schema, {
    type: "object",
    properties: { n: { type: "integer" } },
  });
  assert.deepEqual(out._omnirouteGeminiResponseFormat.responseSchema, {
    type: "OBJECT",
    properties: { n: { type: "INTEGER" } },
  });
  const json = ingress({
    contents: [user("x")],
    generationConfig: { responseMimeType: "application/json" },
  });
  assert.deepEqual(json.response_format, { type: "json_object" });
  const text = ingress({
    contents: [user("x")],
    generationConfig: { responseMimeType: "text/plain" },
  });
  assert.deepEqual(text.response_format, { type: "text" });
});

test("ingress: systemInstruction string, object parts and system_instruction", () => {
  assert.deepEqual(ingress({ systemInstruction: "be brief", contents: [user("x")] }).messages[0], {
    role: "system",
    content: "be brief",
  });
  const obj = ingress({
    system_instruction: { parts: [{ text: "a" }, { text: "b" }] },
    contents: [user("x")],
  });
  assert.deepEqual(obj.messages[0], { role: "system", content: "a\nb" });
});

// ---------------------------------------------------------------------------
// Ingress: media, tools, toolConfig
// ---------------------------------------------------------------------------

test("ingress: inlineData/fileData become image_url/input_audio/file/file_url parts", () => {
  const out = ingress({
    contents: [
      {
        role: "user",
        parts: [
          { text: "look" },
          { inlineData: { mimeType: "image/png", data: "iVBO" } },
          { inlineData: { mimeType: "application/pdf", data: "JVBE" } },
          { inline_data: { mime_type: "audio/wav", data: "UklG" } },
          { inlineData: { mimeType: "audio/ogg", data: "T2dn" } },
          { fileData: { mimeType: "video/mp4", fileUri: "gs://bucket/v.mp4" } },
        ],
      },
      {
        role: "model",
        parts: [{ text: "here" }, { inlineData: { mimeType: "image/jpeg", data: "/9j/" } }],
      },
    ],
  });
  assert.deepEqual(out.messages[0].content, [
    { type: "text", text: "look" },
    { type: "image_url", image_url: { url: "data:image/png;base64,iVBO" } },
    {
      type: "file",
      file: { file_data: "data:application/pdf;base64,JVBE" },
      mime_type: "application/pdf",
    },
    { type: "input_audio", input_audio: { data: "UklG", format: "wav" }, mime_type: "audio/wav" },
    { type: "file", file: { file_data: "data:audio/ogg;base64,T2dn" }, mime_type: "audio/ogg" },
    { type: "file_url", file_url: { url: "gs://bucket/v.mp4" }, mime_type: "video/mp4" },
  ]);
  assert.equal(out.messages[1].role, "assistant");
  assert.deepEqual(out.messages[1].content, [
    { type: "text", text: "here" },
    { type: "image_url", image_url: { url: "data:image/jpeg;base64,/9j/" } },
  ]);
});

test("ingress: functionDeclarations read parameters ?? parametersJsonSchema", () => {
  const out = ingress({
    contents: [user("x")],
    tools: [
      {
        functionDeclarations: [
          {
            name: "a",
            parametersJsonSchema: { type: "object", properties: { q: { type: "string" } } },
          },
          { name: "b", parameters: { type: "object" }, parametersJsonSchema: { type: "string" } },
          { name: "c" },
        ],
      },
    ],
  });
  assert.deepEqual(
    out.tools.map((t: Json) => t.function.parameters),
    [
      { type: "object", properties: { q: { type: "string" } } },
      { type: "object" },
      { type: "object", properties: {} },
    ]
  );
});

test("ingress: toolConfig.functionCallingConfig → tool_choice + exact hint", () => {
  const cases: Array<[Json, unknown]> = [
    [{ mode: "AUTO" }, "auto"],
    [{ mode: "VALIDATED" }, "auto"],
    [{ mode: "NONE" }, "none"],
    [{ mode: "ANY" }, "required"],
    [{ mode: "ANY", allowedFunctionNames: ["a", "b"] }, "required"],
    [
      { mode: "any", allowedFunctionNames: ["a"] },
      { type: "function", function: { name: "a" } },
    ],
  ];
  for (const [fcc, choice] of cases) {
    const out = ingress({ contents: [user("x")], toolConfig: { functionCallingConfig: fcc } });
    assert.deepEqual(out.tool_choice, choice, JSON.stringify(fcc));
    assert.equal(out._omnirouteGeminiToolConfig.functionCallingConfig.mode, fcc.mode.toUpperCase());
  }
  const out = ingress({
    contents: [user("x")],
    tool_config: { function_calling_config: { mode: "ANY", allowed_function_names: ["a"] } },
  });
  assert.deepEqual(out._omnirouteGeminiToolConfig, {
    functionCallingConfig: { mode: "ANY", allowedFunctionNames: ["a"] },
  });
});

// ---------------------------------------------------------------------------
// Ingress: multi-turn thoughts, signatures, functionCall ids, functionResponse
// ---------------------------------------------------------------------------

test("ingress: thought parts become reasoning_content + reasoning_signature, never content", () => {
  const out = ingress({
    contents: [
      user("q"),
      {
        role: "model",
        parts: [
          { text: "pondering", thought: true, thoughtSignature: "sig-think" },
          { text: "answer" },
        ],
      },
    ],
  });
  const assistant = out.messages[1];
  assert.equal(assistant.content, "answer");
  assert.equal(assistant.reasoning_content, "pondering");
  assert.equal(assistant.reasoning_signature, "sig-think");
});

test("ingress: functionCall keeps id and thoughtSignature (own or standalone part)", () => {
  const out = ingress({
    contents: [
      user("q"),
      {
        role: "model",
        parts: [
          { functionCall: { id: "call-a", name: "f", args: { x: 1 } }, thoughtSignature: "sig-a" },
          { thought_signature: "sig-b" },
          { functionCall: { name: "g", args: {} } },
        ],
      },
    ],
  });
  const calls = out.messages[1].tool_calls;
  assert.equal(calls[0].id, "call-a");
  assert.equal(calls[0].thoughtSignature, "sig-a");
  assert.equal(calls[1].thoughtSignature, "sig-b");
  assert.equal(calls[1].function.name, "g");
});

test("ingress: functionResponse parts come first as tool messages; other parts follow", () => {
  const out = ingress({
    contents: [
      user("q"),
      { role: "model", parts: [{ functionCall: { id: "c1", name: "f", args: {} } }] },
      {
        role: "user",
        parts: [
          { text: "and also this image" },
          { functionResponse: { id: "c1", name: "f", response: { result: { ok: 1 } } } },
          { inlineData: { mimeType: "image/png", data: "AAA" } },
        ],
      },
    ],
  });
  const [, call, tool, follow] = out.messages;
  assert.equal(call.role, "assistant");
  assert.deepEqual(tool, { role: "tool", tool_call_id: "c1", content: '{"ok":1}', name: "f" });
  assert.equal(follow.role, "user");
  assert.deepEqual(follow.content, [
    { type: "text", text: "and also this image" },
    { type: "image_url", image_url: { url: "data:image/png;base64,AAA" } },
  ]);
});

test("ingress: primitive/array functionResponse.response never throws", () => {
  for (const [response, content] of [
    ["plain string", '"plain string"'],
    [42, "42"],
    [[1, 2], "[1,2]"],
    [null, "{}"],
    [undefined, "{}"],
    [{ answer: 1 }, '{"answer":1}'],
  ] as const) {
    const out = ingress({
      contents: [
        { role: "model", parts: [{ functionCall: { name: "f", args: {} } }] },
        { role: "user", parts: [{ functionResponse: { name: "f", response } }] },
      ],
    });
    const tool = out.messages.find((m: Json) => m.role === "tool");
    assert.equal(tool.content, content, JSON.stringify(response));
  }
});

test("ingress: a model-role functionResponse turn also maps to tool messages", () => {
  const out = ingress({
    contents: [
      { role: "model", parts: [{ functionCall: { name: "f", args: {} } }] },
      { role: "model", parts: [{ functionResponse: { name: "f", response: { result: "r" } } }] },
    ],
  });
  const tool = out.messages.find((m: Json) => m.role === "tool");
  assert.equal(tool.tool_call_id, out.messages[0].tool_calls[0].id);
  assert.equal(tool.name, "f");
  assert.equal(out.messages.length, 2);
});

// ---------------------------------------------------------------------------
// Egress: openai-to-gemini (standard Gemini and Cloud Code)
// ---------------------------------------------------------------------------

function withHint(hint: Json, extra: Json = {}): Json {
  return { messages: [{ role: "user", content: "hi" }], [HINT]: hint, ...extra };
}

test("egress: thinkingLevel hint is forwarded without thinkingBudget; minimal → low on Pro", () => {
  const pro = gemini(
    "gemini-3-pro-preview",
    withHint({ thinkingLevel: "minimal" }, { reasoning_effort: "minimal" })
  );
  assert.deepEqual(pro.generationConfig.thinkingConfig, {
    thinkingLevel: "low",
    includeThoughts: true,
  });
  const proUpper = gemini("gemini-3-pro-preview", withHint({ thinkingLevel: "MINIMAL" }));
  assert.equal(proUpper.generationConfig.thinkingConfig.thinkingLevel, "LOW");
  const flash = gemini("gemini-3-flash", withHint({ thinkingLevel: "minimal" }));
  assert.equal(flash.generationConfig.thinkingConfig.thinkingLevel, "minimal");
  assert.equal("thinkingBudget" in flash.generationConfig.thinkingConfig, false);
});

test("egress: explicit includeThoughts is honored, including on gemini-3-flash (cap 0)", () => {
  const out = gemini("gemini-3-flash", withHint({ thinkingLevel: "high", includeThoughts: false }));
  assert.deepEqual(out.generationConfig.thinkingConfig, {
    thinkingLevel: "high",
    includeThoughts: false,
  });
  const only = gemini("gemini-3-flash", withHint({ includeThoughts: true }));
  assert.deepEqual(only.generationConfig.thinkingConfig, { includeThoughts: true });
});

test("egress: thinkingBudget hint is capped and Flash-Lite drops budget 0", () => {
  const capped = gemini("gemini-2.5-flash", withHint({ thinkingBudget: 999_999 }));
  assert.equal(capped.generationConfig.thinkingConfig.thinkingBudget, 24576);
  assert.equal(capped.generationConfig.thinkingConfig.includeThoughts, true);
  const lite = gemini("gemini-2.5-flash-lite", withHint({ thinkingBudget: 0 }));
  assert.deepEqual(lite.generationConfig.thinkingConfig, { includeThoughts: false });
  const exact = gemini(
    "gemini-2.5-pro",
    withHint({ thinkingBudget: 1234, includeThoughts: false })
  );
  assert.deepEqual(exact.generationConfig.thinkingConfig, {
    thinkingBudget: 1234,
    includeThoughts: false,
  });
});

test("egress: includeThoughts-only hint does not fabricate a budget or level", () => {
  const out = gemini("gemini-2.5-pro", withHint({ includeThoughts: false }));
  assert.deepEqual(out.generationConfig.thinkingConfig, { includeThoughts: false });
});

test("egress: gemma-4 keeps skipping thinkingConfig even with a hint", () => {
  const out = gemini(
    "gemma-4-27b-it",
    withHint({ thinkingLevel: "high" }, { reasoning_effort: "high" })
  );
  assert.equal(out.generationConfig.thinkingConfig, undefined);
});

test("egress: an operator explicit thinkingLevel still wins over the client hint", () => {
  const out = gemini(
    "gemini-3-pro-preview",
    withHint(
      { thinkingLevel: "low" },
      { generationConfig: { thinkingConfig: { thinkingLevel: "high" } } }
    )
  );
  assert.equal(out.generationConfig.thinkingConfig.thinkingLevel, "high");
  assert.equal(out.generationConfig.thinkingConfig.thinkingBudget, undefined);
});

test("egress: no hint keeps the reasoning_effort path unchanged", () => {
  const out = gemini("gemini-2.5-pro", {
    messages: [{ role: "user", content: "hi" }],
    reasoning_effort: "low",
  });
  assert.equal(out.generationConfig.thinkingConfig.thinkingBudget, 1024);
});

test("egress: Claude 5.5 keeps its numeric tier lock; non-5.5 Claude strips thinkingConfig", () => {
  const body = ingress(
    {
      contents: [user("hi")],
      generationConfig: { thinkingConfig: { thinkingLevel: "HIGH", includeThoughts: true } },
    },
    "antigravity/claude-opus-5-5"
  );
  const c55 = cloudCode("claude-opus-5-5", body);
  assert.equal(c55.model, "claude-opus-5-5-high");
  assert.deepEqual(c55.request.generationConfig.thinkingConfig, {
    thinkingLevel: 3,
    includeThoughts: true,
  });
  const c45 = cloudCode("claude-sonnet-4-5-thinking", body);
  assert.equal(c45.request.generationConfig.thinkingConfig, undefined);
});

test("egress: topK hint, stop, candidateCount/seed/penalties reach generationConfig", () => {
  const body = ingress({
    contents: [user("hi")],
    generationConfig: {
      topK: 12,
      stopSequences: ["STOP"],
      candidateCount: 1,
      seed: 3,
      presencePenalty: 0.1,
      frequencyPenalty: 0.2,
    },
  });
  const gc = gemini("gemini-2.5-pro", body).generationConfig;
  assert.equal(gc.topK, 12);
  assert.deepEqual(gc.stopSequences, ["STOP"]);
  assert.equal(gc.candidateCount, 1);
  assert.equal(gc.seed, 3);
  assert.equal(gc.presencePenalty, 0.1);
  assert.equal(gc.frequencyPenalty, 0.2);
  const cc = cloudCode("gemini-3-pro-preview", body).request.generationConfig;
  assert.equal(cc.topK, 12, "hint beats the Antigravity topK default");
});

test("egress: Antigravity Claude drops candidateCount/penalties/seed", () => {
  const body = ingress({
    contents: [user("hi")],
    generationConfig: { candidateCount: 1, seed: 3, presencePenalty: 0.1, frequencyPenalty: 0.2 },
  });
  const gc = cloudCode("claude-sonnet-4-5", body).request.generationConfig;
  for (const key of ["candidateCount", "seed", "presencePenalty", "frequencyPenalty"]) {
    assert.equal(key in gc, false, key);
  }
});

test("egress: responseJsonSchema is forwarded verbatim (2020-12 keywords intact)", () => {
  const schema = {
    $defs: { s: { type: "string" } },
    type: "object",
    properties: { a: { anyOf: [{ $ref: "#/$defs/s" }, { type: "null" }] } },
    additionalProperties: false,
  };
  const body = ingress({
    contents: [user("x")],
    generationConfig: { responseMimeType: "application/json", responseJsonSchema: schema },
  });
  const gc = gemini("gemini-2.5-pro", body).generationConfig;
  assert.equal(gc.responseMimeType, "application/json");
  assert.deepEqual(gc.responseJsonSchema, schema);
  assert.equal(gc.responseSchema, undefined);
  const viaCli = translateChatRequestToGeminiCli({ ...body, model: "gemini-2.5-pro" }).body as Json;
  assert.deepEqual(viaCli.request.generationConfig.responseJsonSchema, schema);
});

test("egress: OpenAI response_format.json_schema is still cleaned into responseSchema", () => {
  const gc = gemini("gemini-2.5-pro", {
    messages: [{ role: "user", content: "x" }],
    response_format: {
      type: "json_schema",
      json_schema: { schema: { type: "object", additionalProperties: false, properties: {} } },
    },
  }).generationConfig;
  assert.equal(gc.responseMimeType, "application/json");
  assert.equal(gc.responseJsonSchema, undefined);
  assert.equal(gc.responseSchema.additionalProperties, undefined);
});

test("egress: toolConfig hint (ANY + allowedFunctionNames) is honored, not overwritten", () => {
  const body = ingress({
    contents: [user("x")],
    tools: [{ functionDeclarations: [{ name: "lookup", parameters: { type: "object" } }] }],
    toolConfig: { functionCallingConfig: { mode: "ANY", allowedFunctionNames: ["lookup"] } },
  });
  assert.deepEqual(gemini("gemini-2.5-pro", body).toolConfig, {
    functionCallingConfig: { mode: "ANY", allowedFunctionNames: ["lookup"] },
  });
  assert.deepEqual(cloudCode("gemini-3-pro-preview", body).request.toolConfig, {
    functionCallingConfig: { mode: "ANY", allowedFunctionNames: ["lookup"] },
  });
  const noTools = ingress({
    contents: [user("x")],
    toolConfig: { functionCallingConfig: { mode: "NONE" } },
  });
  assert.equal(
    gemini("gemini-2.5-pro", noTools).toolConfig,
    undefined,
    "no toolConfig without tools"
  );
});

test("egress: assistant media parts survive (no extractTextContent drop)", () => {
  const out = gemini("gemini-2.5-pro", {
    messages: [
      { role: "user", content: "draw" },
      {
        role: "assistant",
        content: [
          { type: "text", text: "here" },
          { type: "image_url", image_url: { url: "data:image/png;base64,AAA" } },
        ],
      },
      { role: "user", content: "thanks" },
    ],
  });
  assert.deepEqual(out.contents[1], {
    role: "model",
    parts: [{ text: "here" }, { inlineData: { mimeType: "image/png", data: "AAA" } }],
  });
});

test("geminiHelper: fileData keeps the caller mime_type and accepts gs:// / Files API URIs", () => {
  assert.deepEqual(
    convertOpenAIContentToParts([
      { type: "file_url", file_url: { url: "gs://b/doc.pdf" }, mime_type: "application/pdf" },
      {
        type: "file_url",
        file_url: { url: "https://generativelanguage.googleapis.com/v1beta/files/abc" },
        mime_type: "video/mp4",
      },
      { type: "file_url", file_url: { url: "files/abc-123" }, mime_type: "audio/mp3" },
      { type: "image_url", image_url: { url: "https://example.com/a.png" } },
      { type: "file_url", file_url: { url: "ftp://nope" } },
    ]),
    [
      { fileData: { fileUri: "gs://b/doc.pdf", mimeType: "application/pdf" } },
      {
        fileData: {
          fileUri: "https://generativelanguage.googleapis.com/v1beta/files/abc",
          mimeType: "video/mp4",
        },
      },
      { fileData: { fileUri: "files/abc-123", mimeType: "audio/mp3" } },
      { fileData: { fileUri: "https://example.com/a.png", mimeType: "image/*" } },
    ]
  );
});

// ---------------------------------------------------------------------------
// Egress: geminiCli
// ---------------------------------------------------------------------------

test("geminiCli: parseContentParts handles file, file_url, audio and native parts", () => {
  assert.deepEqual(
    parseContentParts([
      { type: "text", text: "t" },
      { type: "image_url", image_url: { url: "data:image/png;base64,AAA" } },
      { type: "file", file: { file_data: "data:application/pdf;base64,JVB" } },
      { type: "file_url", file_url: { url: "gs://b/v.mp4" }, mime_type: "video/mp4" },
      { type: "input_audio", input_audio: { data: "UklG", format: "mp3" } },
      { inlineData: { mimeType: "image/jpeg", data: "/9j" } },
      { fileData: { mimeType: "text/plain", fileUri: "files/x" } },
      { type: "image_url", image_url: { url: "javascript:alert(1)" } },
    ]),
    [
      { text: "t" },
      { inlineData: { mimeType: "image/png", data: "AAA" } },
      { inlineData: { mimeType: "application/pdf", data: "JVB" } },
      { fileData: { mimeType: "video/mp4", fileUri: "gs://b/v.mp4" } },
      { inlineData: { mimeType: "audio/mpeg", data: "UklG" } },
      { inlineData: { mimeType: "image/jpeg", data: "/9j" } },
      { fileData: { mimeType: "text/plain", fileUri: "files/x" } },
    ]
  );
});

test("geminiCli: stop, topK hint, sampling, response_format and toolConfig hint", () => {
  const body = ingress(
    {
      contents: [user("x")],
      tools: [{ functionDeclarations: [{ name: "f", parameters: { type: "object" } }] }],
      toolConfig: { functionCallingConfig: { mode: "NONE" } },
      generationConfig: { stopSequences: ["Z"], topK: 5, seed: 9, responseMimeType: "text/plain" },
    },
    "gemini_cli/gemini-2.5-pro"
  );
  const req = (translateChatRequestToGeminiCli({ ...body, model: "gemini-2.5-pro" }).body as Json)
    .request;
  assert.deepEqual(req.generationConfig.stopSequences, ["Z"]);
  assert.equal(req.generationConfig.topK, 5);
  assert.equal(req.generationConfig.seed, 9);
  assert.equal(req.generationConfig.responseMimeType, "text/plain");
  assert.deepEqual(req.toolConfig, { functionCallingConfig: { mode: "NONE" } });
  // Portable fallback (hints already stripped by the pre-executor boundary).
  const portable = (
    translateChatRequestToGeminiCli({
      model: "gemini-2.5-pro",
      messages: [{ role: "user", content: "x" }],
      stop: "END",
      response_format: { type: "json_object" },
    }).body as Json
  ).request.generationConfig;
  assert.deepEqual(portable.stopSequences, ["END"]);
  assert.equal(portable.responseMimeType, "application/json");
});

test("geminiCli: thinking hint wins and is clamped (minimal → low on Pro)", () => {
  const body = withHint(
    { thinkingLevel: "minimal", includeThoughts: false },
    { reasoning_effort: "minimal" }
  );
  const req = (
    translateChatRequestToGeminiCli({ ...body, model: "gemini-3-pro-preview" }).body as Json
  ).request;
  assert.deepEqual(req.generationConfig.thinkingConfig, {
    thinkingLevel: "low",
    includeThoughts: false,
  });
  const budget = (
    translateChatRequestToGeminiCli({
      ...withHint({ thinkingBudget: 0 }),
      model: "gemini-2.5-flash-lite",
    }).body as Json
  ).request.generationConfig.thinkingConfig;
  assert.deepEqual(budget, { includeThoughts: false });
});

// ---------------------------------------------------------------------------
// Egress: Antigravity executor toolConfig non-clobber
// ---------------------------------------------------------------------------

async function transform(model: string, request: Json, extra: Json = {}): Promise<Json> {
  const executor = new AntigravityExecutor();
  return (await executor.transformRequest(model, { request, ...extra }, true, {
    projectId: "p",
  })) as Json;
}

const TOOLS = [{ functionDeclarations: [{ name: "lookup", parameters: { type: "object" } }] }];

test("antigravity executor preserves the caller's ANY/NONE toolConfig", async () => {
  for (const fcc of [
    { mode: "ANY", allowedFunctionNames: ["lookup"] },
    { mode: "NONE" },
    { mode: "AUTO" },
  ]) {
    const out = await transform("antigravity/gemini-3.1-pro", {
      contents: [user("x")],
      tools: TOOLS,
      toolConfig: { functionCallingConfig: fcc },
    });
    assert.deepEqual(out.request.toolConfig, { functionCallingConfig: fcc });
  }
});

test("antigravity executor defaults to VALIDATED only when toolConfig is unset", async () => {
  const out = await transform("antigravity/gemini-3.1-pro", {
    contents: [user("x")],
    tools: TOOLS,
  });
  assert.deepEqual(out.request.toolConfig, { functionCallingConfig: { mode: "VALIDATED" } });
  const none = await transform("antigravity/gemini-3.1-pro", { contents: [user("x")] });
  assert.equal(none.request.toolConfig, undefined);
});

test("antigravity executor Claude path sanitizes allowedFunctionNames like the declarations", async () => {
  const out = await transform("antigravity/claude-sonnet-4-5", {
    contents: [user("x")],
    tools: [
      { functionDeclarations: [{ name: "mcp.search-docs", parameters: { type: "object" } }] },
    ],
    toolConfig: {
      functionCallingConfig: { mode: "ANY", allowedFunctionNames: ["mcp.search-docs"] },
    },
  });
  const declared = out.request.tools[0].functionDeclarations[0].name;
  assert.equal(declared, "mcp_search_docs");
  assert.deepEqual(out.request.toolConfig.functionCallingConfig.allowedFunctionNames, [declared]);
});

test("antigravity executor strips stray _omniroute* fields from the envelope", async () => {
  const out = await transform(
    "antigravity/gemini-3.1-pro",
    { contents: [user("x")] },
    { _omnirouteGeminiThinkingConfig: { thinkingLevel: "high" }, _omnirouteAnything: 1 }
  );
  assert.equal(
    Object.keys(out).some((key) => key.startsWith("_omniroute")),
    false
  );
});

// ---------------------------------------------------------------------------
// Proxy policy overrides + tool-turn survival
// ---------------------------------------------------------------------------

function hinted(): Json {
  return {
    model: "gemini-2.5-pro",
    messages: [{ role: "user", content: "x" }],
    reasoning_effort: "high",
    [HINT]: { thinkingLevel: "HIGH", includeThoughts: true },
  };
}

test("thinkingBudget AUTO / CUSTOM / ADAPTIVE drop the client hint; PASSTHROUGH keeps it", () => {
  assert.equal((applyThinkingBudget(hinted(), { mode: "auto" }) as Json)[HINT], undefined);
  const custom = applyThinkingBudget(hinted(), { mode: "custom", customBudget: 4096 }) as Json;
  assert.equal(custom[HINT], undefined);
  assert.equal(custom.reasoning_effort, "medium");
  assert.equal(
    (applyThinkingBudget(hinted(), { mode: "adaptive", effortLevel: "low" }) as Json)[HINT],
    undefined
  );
  assert.deepEqual(
    (applyThinkingBudget(hinted(), { mode: "passthrough" }) as Json)[HINT],
    hinted()[HINT]
  );
});

test("reasoning routing rules (clearReasoning / clearDiscreteReasoning / removeBudgets) drop the hint", () => {
  const rule = (effortMode: string, targetEffort: string, budgetAction: string) =>
    applyReasoningRuleDirective({
      ...hinted(),
      _omnirouteReasoningRule: {
        id: "r1",
        effortMode,
        targetEffort,
        budgetAction,
        budgetTokens: null,
      },
    }) as Json;
  assert.equal(rule("force", "none", "remove")[HINT], undefined, "clearReasoning");
  assert.equal(rule("force", "low", "preserve")[HINT], undefined, "clearDiscreteReasoning");
  assert.equal(rule("default", "low", "remove")[HINT], undefined, "removeBudgets");
  assert.deepEqual(rule("default", "low", "preserve")[HINT], hinted()[HINT]);
});

test("tool-continuation turns keep reasoning_effort and the hint (normalizeThinkingConfig)", () => {
  const body = ingress({
    contents: [
      user("q"),
      { role: "model", parts: [{ functionCall: { name: "f", args: {} } }] },
      { role: "user", parts: [{ functionResponse: { name: "f", response: { result: 1 } } }] },
    ],
    generationConfig: { thinkingConfig: { thinkingLevel: "HIGH", includeThoughts: true } },
  });
  assert.equal(body.messages.at(-1).role, "tool");
  const normalized = normalizeThinkingConfig(body) as Json;
  assert.equal(normalized.reasoning_effort, "high");
  assert.deepEqual(normalized[HINT], { thinkingLevel: "HIGH", includeThoughts: true });
  const out = gemini("gemini-3-pro-preview", normalized);
  assert.deepEqual(out.generationConfig.thinkingConfig, {
    thinkingLevel: "HIGH",
    includeThoughts: true,
  });
});
