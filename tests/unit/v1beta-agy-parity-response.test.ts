// /v1beta (agy / @google/genai) response-side parity and no-leak guarantees:
//   - OpenAI → Gemini (streaming + non-streaming): includeThoughts:false suppression,
//     functionCall.id, thoughtSignature re-emission, usageMetadata (cached tokens, no
//     double-counted thoughts, trailing usage-only chunk);
//   - Gemini → OpenAI translators and non-streaming collectors (gemini-to-openai,
//     antigravity sseCollect, sseParser/geminiResponse, reassembleGeminiCliChunks,
//     responseTranslator signatureNamespace) keep thoughts and signatures;
//   - the `_omniroute*` hints, bare `top_k` and `body.reasoning` never reach OpenAI,
//     Anthropic, Responses or Cloud Code payloads;
//   - live gemini-cli pipeline: prepareUpstreamBody keeps only the v1beta hints so
//     GeminiCliExecutor emits exact topK/schema/toolConfig/thinkingConfig, marker-free.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-v1beta-agy-resp-"));

const { openAIChunkToGeminiChunk, transformOpenAISSEToGeminiSSE, convertOpenAIResponseToGemini } =
  await import("../../open-sse/translator/response/openai-to-gemini-sse.ts");
const { geminiToOpenAIResponse } =
  await import("../../open-sse/translator/response/gemini-to-openai.ts");
const { processAntigravitySSEPayload, collectAntigravityStreamToResponse } =
  await import("../../open-sse/executors/antigravity/sseCollect.ts");
const { parseSSEToGeminiResponse } =
  await import("../../open-sse/handlers/sseParser/geminiResponse.ts");
const { reassembleGeminiCliChunks } =
  await import("../../open-sse/translator/response/geminiCli.ts");
const { translateNonStreamingResponse } =
  await import("../../open-sse/handlers/responseTranslator.ts");
const { clearGeminiThoughtSignatures, getGeminiThoughtSignature } =
  await import("../../open-sse/services/geminiThoughtSignatureStore.ts");
const { convertGeminiToInternal } =
  await import("../../src/app/api/v1beta/models/[...path]/convertGeminiToInternal.ts");
const { openaiToGeminiRequest, openaiToAntigravityRequest } =
  await import("../../open-sse/translator/request/openai-to-gemini.ts");
const { translateRequest } = await import("../../open-sse/translator/index.ts");
const { FORMATS } = await import("../../open-sse/translator/formats.ts");
const { stripInternalBodyFields } = await import("../../open-sse/config/cliFingerprints.ts");
const { AntigravityExecutor } = await import("../../open-sse/executors/antigravity.ts");
const { GeminiCliExecutor } = await import("../../open-sse/executors/geminiCli.ts");
const { prepareUpstreamBody } = await import("../../open-sse/handlers/chatCore/upstreamBody.ts");

// Loosely-typed view of translated payloads for deep assertions.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>;

test.beforeEach(() => clearGeminiThoughtSignatures());

function sse(lines: string[]): Response {
  const body = lines.map((line) => `data: ${line}\n\n`).join("");
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(body));
        controller.close();
      },
    }),
    { status: 200, headers: { "Content-Type": "text/event-stream" } }
  );
}

async function readEvents(response: Response): Promise<Json[]> {
  const text = await response.text();
  return text
    .split("\n")
    .map((line) => line.replace(/\r$/, ""))
    .filter((line) => line.startsWith("data:"))
    .map((line) => JSON.parse(line.slice(5).trim()));
}

// ---------------------------------------------------------------------------
// OpenAI → Gemini (what the /v1beta client receives)
// ---------------------------------------------------------------------------

test("stream: includeThoughts:false suppresses thought parts; undefined/true keep them", () => {
  const chunk = { choices: [{ delta: { reasoning_content: "hmm", content: "hi" } }] };
  const off = openAIChunkToGeminiChunk(chunk, "m", {}, { includeThoughts: false });
  assert.deepEqual(off!.candidates![0].content.parts, [{ text: "hi" }]);
  for (const includeThoughts of [undefined, true]) {
    const on = openAIChunkToGeminiChunk(chunk, "m", {}, { includeThoughts });
    assert.deepEqual(on!.candidates![0].content.parts, [
      { text: "hmm", thought: true },
      { text: "hi" },
    ]);
  }
  const onlyThought = { choices: [{ delta: { reasoning_content: "hmm" } }] };
  assert.equal(openAIChunkToGeminiChunk(onlyThought, "m", {}, { includeThoughts: false }), null);
});

test("stream: thought signature (reasoning_details / reasoning_signature) is re-emitted", () => {
  const viaDetails = openAIChunkToGeminiChunk(
    {
      choices: [
        {
          delta: {
            reasoning_content: "r",
            reasoning_details: [{ type: "reasoning.encrypted", signature: "sig-d" }],
          },
        },
      ],
    },
    "m",
    {}
  );
  assert.deepEqual(viaDetails!.candidates![0].content.parts[0], {
    text: "r",
    thought: true,
    thoughtSignature: "sig-d",
  });
  const viaField = openAIChunkToGeminiChunk(
    { choices: [{ delta: { reasoning_content: "r", reasoning_signature: "sig-f" } }] },
    "m",
    {}
  );
  assert.equal(viaField!.candidates![0].content.parts[0].thoughtSignature, "sig-f");
});

test("stream: flushed functionCall carries id and thoughtSignature", () => {
  const state = {};
  openAIChunkToGeminiChunk(
    {
      choices: [
        {
          delta: {
            tool_calls: [
              {
                index: 0,
                id: "call_9",
                thought_signature: "sig-tc",
                function: { name: "lookup", arguments: '{"q":1}' },
              },
            ],
          },
        },
      ],
    },
    "m",
    state
  );
  const done = openAIChunkToGeminiChunk(
    { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
    "m",
    state
  );
  assert.deepEqual(done!.candidates![0].content.parts, [
    { thoughtSignature: "sig-tc", functionCall: { id: "call_9", name: "lookup", args: { q: 1 } } },
  ]);
});

test("usageMetadata: cached tokens, thoughts not double-counted, trailing usage-only chunk", () => {
  const usage = {
    prompt_tokens: 100,
    completion_tokens: 50,
    total_tokens: 150,
    prompt_tokens_details: { cached_tokens: 40 },
    completion_tokens_details: { reasoning_tokens: 20 },
  };
  const expected = {
    promptTokenCount: 100,
    candidatesTokenCount: 30,
    totalTokenCount: 150,
    thoughtsTokenCount: 20,
    cachedContentTokenCount: 40,
  };
  const state = {};
  const finish = openAIChunkToGeminiChunk(
    { choices: [{ delta: {}, finish_reason: "stop" }] },
    "m",
    state
  );
  assert.equal(finish!.usageMetadata, undefined);
  const trailing = openAIChunkToGeminiChunk({ choices: [], usage, model: "gm" }, "m", state);
  assert.deepEqual(trailing, { usageMetadata: expected, modelVersion: "gm" });
  assert.equal(openAIChunkToGeminiChunk({ choices: [], usage }, "m", state), null, "emitted once");
  const inline = openAIChunkToGeminiChunk(
    { choices: [{ delta: {}, finish_reason: "stop" }], usage },
    "m",
    {}
  );
  assert.deepEqual(inline!.usageMetadata, expected);
});

test("stream e2e: includeThoughts:false threads through transformOpenAISSEToGeminiSSE", async () => {
  const upstream = sse([
    '{"choices":[{"delta":{"reasoning_content":"secret"}}]}',
    '{"choices":[{"delta":{"content":"visible"}}]}',
    '{"choices":[{"delta":{},"finish_reason":"stop"}]}',
    '{"choices":[],"usage":{"prompt_tokens":1,"completion_tokens":2,"total_tokens":3}}',
    "[DONE]",
  ]);
  const events = await readEvents(
    transformOpenAISSEToGeminiSSE(upstream, "m", { includeThoughts: false })
  );
  const parts = events.flatMap((e) => e.candidates?.[0]?.content?.parts ?? []);
  assert.equal(
    parts.some((p: Json) => p.thought),
    false
  );
  assert.equal(parts.map((p: Json) => p.text).join(""), "visible");
  assert.deepEqual(events.at(-1)!.usageMetadata, {
    promptTokenCount: 1,
    candidatesTokenCount: 2,
    totalTokenCount: 3,
  });
});

test("non-stream: id, signatures, includeThoughts and usage parity", async () => {
  const body = {
    model: "gm",
    choices: [
      {
        finish_reason: "tool_calls",
        message: {
          role: "assistant",
          content: null,
          reasoning_content: "plan",
          reasoning_signature: "sig-r",
          tool_calls: [
            {
              id: "call_1",
              type: "function",
              thought_signature: "sig-1",
              function: { name: "f", arguments: "{}" },
            },
          ],
        },
      },
    ],
    usage: {
      prompt_tokens: 5,
      completion_tokens: 9,
      total_tokens: 14,
      completion_tokens_details: { reasoning_tokens: 4 },
    },
  };
  const on = (await (await convertOpenAIResponseToGemini(Response.json(body), "m")).json()) as Json;
  assert.deepEqual(on.candidates[0].content.parts, [
    { text: "plan", thought: true, thoughtSignature: "sig-r" },
    { thoughtSignature: "sig-1", functionCall: { id: "call_1", name: "f", args: {} } },
  ]);
  assert.deepEqual(on.usageMetadata, {
    promptTokenCount: 5,
    candidatesTokenCount: 5,
    totalTokenCount: 14,
    thoughtsTokenCount: 4,
  });
  const off = (await (
    await convertOpenAIResponseToGemini(Response.json(body), "m", { includeThoughts: false })
  ).json()) as Json;
  assert.equal(
    off.candidates[0].content.parts.some((p: Json) => p.thought),
    false
  );
});

// ---------------------------------------------------------------------------
// Gemini → OpenAI translators and collectors
// ---------------------------------------------------------------------------

function newState(ns: string | null = null): Json {
  return { toolCalls: new Map(), functionIndex: 0, signatureNamespace: ns };
}

test("gemini-to-openai: thought_signature on tool calls (cached under the namespace)", () => {
  const state = newState("conn-1");
  const out = geminiToOpenAIResponse(
    {
      candidates: [
        {
          content: {
            parts: [
              { text: "think", thought: true, thoughtSignature: "sig-t" },
              { functionCall: { id: "fc-1", name: "lookup", args: {} }, thoughtSignature: "sig-f" },
            ],
          },
        },
      ],
    },
    state
  ) as Json[];
  const reasoning = out.find((c) => c.choices[0].delta.reasoning_content);
  assert.deepEqual(reasoning!.choices[0].delta.reasoning_details, [
    { type: "reasoning.encrypted", signature: "sig-t" },
  ]);
  const toolCall = out.find((c) => c.choices[0].delta.tool_calls)!.choices[0].delta.tool_calls[0];
  assert.equal(toolCall.id, "fc-1");
  assert.equal(toolCall.thought_signature, "sig-f");
  assert.equal(getGeminiThoughtSignature("conn-1:fc-1"), "sig-f");
});

test("antigravity sseCollect: thoughts, signed text, signatures, usage, no duplicate calls", () => {
  const collected: Json = {
    textContent: "",
    finishReason: "stop",
    toolCalls: [],
    usage: null,
    remainingCredits: null,
    signatureNamespace: "conn-2",
  };
  processAntigravitySSEPayload(
    JSON.stringify({
      response: {
        candidates: [
          {
            content: {
              parts: [
                { text: "reasoning", thought: true },
                { text: "Answer", thoughtSignature: "sig-txt" },
                { functionCall: { id: "fc-2", name: "f", args: { a: 1 } } },
              ],
            },
            finishReason: "STOP",
          },
        ],
        usageMetadata: {
          promptTokenCount: 10,
          candidatesTokenCount: 5,
          thoughtsTokenCount: 7,
          cachedContentTokenCount: 4,
          totalTokenCount: 22,
        },
      },
    }),
    collected as never
  );
  assert.equal(collected.reasoningContent, "reasoning");
  assert.equal(collected.textContent, "Answer");
  assert.equal(collected.toolCalls.length, 1, "native functionCall collected exactly once");
  assert.equal(collected.toolCalls[0].thought_signature, "sig-txt");
  assert.equal(getGeminiThoughtSignature("conn-2:fc-2"), "sig-txt");
  assert.deepEqual(collected.usage, {
    prompt_tokens: 10,
    completion_tokens: 12,
    total_tokens: 22,
    completion_tokens_details: { reasoning_tokens: 7 },
    prompt_tokens_details: { cached_tokens: 4 },
  });
});

test("antigravity collectAntigravityStreamToResponse surfaces reasoning_content", async () => {
  const response = sse([
    JSON.stringify({
      response: {
        candidates: [
          {
            content: { parts: [{ text: "why", thought: true }, { text: "ok" }] },
            finishReason: "STOP",
          },
        ],
      },
    }),
  ]);
  const result = await collectAntigravityStreamToResponse({
    response,
    model: "gemini-3-pro",
    url: "u",
    headers: {},
    transformedBody: {},
    timeoutMs: 5000,
  });
  const body = (await result.response.json()) as Json;
  assert.deepEqual(body.choices[0].message, {
    role: "assistant",
    content: "ok",
    reasoning_content: "why",
  });
});

test("sseParser/geminiResponse: native functionCall, thoughts, signatures and usage", () => {
  const raw = [
    `data: ${JSON.stringify({
      candidates: [
        {
          content: {
            parts: [
              { text: "deliberate", thought: true, thoughtSignature: "sig-g" },
              { functionCall: { name: "search", args: { q: "x" } } },
            ],
          },
          finishReason: "STOP",
        },
      ],
      usageMetadata: {
        promptTokenCount: 3,
        candidatesTokenCount: 2,
        thoughtsTokenCount: 1,
        totalTokenCount: 6,
      },
    })}`,
  ].join("\n");
  const parsed = parseSSEToGeminiResponse(raw, "m", "conn-3") as Json;
  const message = parsed.choices[0].message;
  assert.equal(parsed.choices[0].finish_reason, "tool_calls");
  assert.equal(message.reasoning_content, "deliberate");
  assert.equal(message.tool_calls.length, 1);
  assert.equal(message.tool_calls[0].function.name, "search");
  assert.equal(message.tool_calls[0].thought_signature, "sig-g");
  assert.equal(getGeminiThoughtSignature(`conn-3:${message.tool_calls[0].id}`), "sig-g");
  assert.deepEqual(parsed.usage, {
    prompt_tokens: 3,
    completion_tokens: 3,
    total_tokens: 6,
    completion_tokens_details: { reasoning_tokens: 1 },
  });
});

test("reassembleGeminiCliChunks keeps thought_signature on tool calls", () => {
  const out = reassembleGeminiCliChunks(
    [
      {
        id: "x",
        choices: [
          {
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: "c1",
                  thought_signature: "sig-cli",
                  function: { name: "f", arguments: "{}" },
                },
              ],
            },
          },
        ],
      },
      { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
    ],
    "gemini-2.5-pro"
  ) as Json;
  assert.equal(out.choices[0].message.tool_calls[0].thought_signature, "sig-cli");
});

test("responseTranslator stores signatures under the connection namespace", () => {
  const response = {
    candidates: [
      {
        content: {
          parts: [
            { text: "t", thought: true, thoughtSignature: "sig-n" },
            { functionCall: { id: "fc-n", name: "f", args: {} } },
          ],
        },
        finishReason: "STOP",
      },
    ],
  };
  const out = translateNonStreamingResponse(
    response,
    FORMATS.GEMINI,
    FORMATS.OPENAI,
    null,
    null,
    "conn-9"
  ) as Json;
  const message = out.choices[0].message;
  assert.equal(message.tool_calls[0].thought_signature, "sig-n");
  assert.deepEqual(message.reasoning_details, [
    { type: "reasoning.encrypted", signature: "sig-n" },
  ]);
  assert.equal(getGeminiThoughtSignature("conn-9:fc-n"), "sig-n");
  assert.equal(getGeminiThoughtSignature("fc-n"), null, "no un-namespaced copy");
});

test("round trip: a /v1beta client's echoed functionCall.id resolves the cached signature", () => {
  const state = newState("conn-rt");
  geminiToOpenAIResponse(
    {
      candidates: [
        {
          content: {
            parts: [{ functionCall: { name: "lookup", args: {} }, thoughtSignature: "sig-rt" }],
          },
        },
      ],
    },
    state
  );
  const [toolCall] = [...state.toolCalls.values()] as Json[];
  const gem = openAIChunkToGeminiChunk(
    {
      choices: [
        {
          delta: { tool_calls: [{ index: 0, ...toolCall } as never] },
          finish_reason: "tool_calls",
        },
      ],
    },
    "m",
    {}
  );
  const echoed = gem!.candidates![0].content.parts[0];
  assert.equal(echoed.functionCall!.id, toolCall.id);
  // Turn 2: the SDK sends the model turn back verbatim, minus the signature.
  const internal = convertGeminiToInternal(
    {
      contents: [
        { role: "user", parts: [{ text: "q" }] },
        { role: "model", parts: [{ functionCall: echoed.functionCall }] },
        {
          role: "user",
          parts: [
            { functionResponse: { id: toolCall.id, name: "lookup", response: { result: 1 } } },
          ],
        },
      ],
    },
    "gemini/gemini-3-pro-preview",
    false
  );
  const request = openaiToGeminiRequest("gemini-3-pro-preview", internal as Json, false, {
    _signatureNamespace: "conn-rt",
  }) as Json;
  const callPart = request.contents.find((c: Json) => c.role === "model").parts[0];
  assert.equal(callPart.thoughtSignature, "sig-rt");
  assert.equal(callPart.functionCall.id, toolCall.id);
});

// ---------------------------------------------------------------------------
// No leakage of hints / bare top_k / body.reasoning
// ---------------------------------------------------------------------------

function fullV1betaBody(model: string): Json {
  return convertGeminiToInternal(
    {
      contents: [{ role: "user", parts: [{ text: "hi" }] }],
      tools: [{ functionDeclarations: [{ name: "f", parameters: { type: "object" } }] }],
      toolConfig: { functionCallingConfig: { mode: "ANY", allowedFunctionNames: ["f"] } },
      generationConfig: {
        topK: 8,
        thinkingConfig: { thinkingLevel: "HIGH", includeThoughts: true },
        responseMimeType: "application/json",
        responseJsonSchema: { type: "object" },
      },
    },
    model,
    false
  ) as Json;
}

function assertNoLeak(label: string, payload: unknown, opts: { allowReasoning?: boolean } = {}) {
  const json = JSON.stringify(payload);
  assert.equal(json.includes("_omniroute"), false, `${label}: _omniroute* leaked`);
  assert.equal(/"top_k"/.test(json), false, `${label}: bare top_k leaked`);
  if (!opts.allowReasoning) {
    assert.equal(
      Object.prototype.hasOwnProperty.call(payload as Json, "reasoning"),
      false,
      `${label}: body.reasoning leaked`
    );
  }
}

test("no leak: ingress never sets bare top_k or body.reasoning", () => {
  const body = fullV1betaBody("openai/gpt-4o");
  assert.equal("top_k" in body, false);
  assert.equal("reasoning" in body, false);
  assert.ok(body._omnirouteGeminiThinkingConfig, "hint exists before egress");
});

test("no leak: OpenAI, Anthropic and Responses egress after the dispatch boundary", () => {
  for (const [label, target, model, opts] of [
    ["openai", FORMATS.OPENAI, "gpt-4o", {}],
    ["claude", FORMATS.CLAUDE, "claude-sonnet-4-5", {}],
    // Responses carries effort in its native `reasoning` object.
    ["responses", FORMATS.OPENAI_RESPONSES, "gpt-5", { allowReasoning: true }],
  ] as const) {
    const translated = translateRequest(
      FORMATS.OPENAI,
      target,
      model,
      fullV1betaBody(model),
      false
    );
    stripInternalBodyFields(translated);
    assertNoLeak(label, translated, opts);
  }
});

test("no leak: Gemini and Cloud Code egress never carry the hints", async () => {
  assertNoLeak("gemini", openaiToGeminiRequest("gemini-2.5-pro", fullV1betaBody("g"), false));
  const envelope = openaiToAntigravityRequest("gemini-3-pro-preview", fullV1betaBody("a"), true, {
    projectId: "p",
  }) as Json;
  assertNoLeak("cloud-code envelope", { ...envelope, _toolNameMap: undefined });
  const transformed = await new AntigravityExecutor().transformRequest(
    "antigravity/claude-sonnet-4-5",
    { ...envelope, _omnirouteGeminiToolConfig: { functionCallingConfig: { mode: "ANY" } } },
    true,
    { projectId: "p" }
  );
  assertNoLeak("antigravity executor", { ...(transformed as Json), _toolNameMap: undefined });
});

// ---------------------------------------------------------------------------
// Live pipeline: gemini-cli translates inside its executor, after prepareUpstreamBody
// ---------------------------------------------------------------------------

const HINT_KEYS = [
  "_omnirouteGeminiThinkingConfig",
  "_omnirouteGeminiGenerationConfig",
  "_omnirouteGeminiResponseFormat",
  "_omnirouteGeminiToolConfig",
];
const PIPELINE_SCHEMA = {
  type: "object",
  $defs: { item: { anyOf: [{ type: "string" }, { type: "integer" }] } },
  properties: { items: { type: "array", items: { $ref: "#/$defs/item" } } },
  additionalProperties: false,
};

function pipelineBody(model: string): Json {
  const body = convertGeminiToInternal(
    {
      contents: [{ role: "user", parts: [{ text: "hi" }] }],
      tools: [
        {
          functionDeclarations: [
            { name: "lookup_a", parameters: { type: "object" } },
            { name: "lookup_b", parameters: { type: "object" } },
          ],
        },
      ],
      toolConfig: {
        functionCallingConfig: { mode: "ANY", allowedFunctionNames: ["lookup_a", "lookup_b"] },
      },
      generationConfig: {
        topK: 7,
        thinkingConfig: { thinkingBudget: 4096, includeThoughts: true },
        responseMimeType: "application/json",
        responseJsonSchema: PIPELINE_SCHEMA,
      },
    },
    model,
    false
  ) as Json;
  return { ...body, _omnirouteContextHandoff: true, _omnirouteUniversalHandoff: true };
}

test("live pipeline: gemini-cli keeps only the v1beta hints through prepareUpstreamBody", async () => {
  const prepared = await prepareUpstreamBody({
    translatedBody: pipelineBody("gemini-cli/gemini-2.5-pro"),
    modelToCall: "gemini-2.5-pro",
    provider: "gemini-cli",
    targetFormat: "gemini-cli",
    credentials: null,
  });
  for (const key of HINT_KEYS) assert.ok(prepared[key], `${key} kept for gemini-cli`);
  assert.equal("_omnirouteContextHandoff" in prepared, false);
  assert.equal("_omnirouteUniversalHandoff" in prepared, false);

  const transformed = (await new GeminiCliExecutor().transformRequest(
    "gemini-2.5-pro",
    prepared,
    false,
    { projectId: "proj-1" }
  )) as Json;
  assert.equal(JSON.stringify(transformed).includes("_omniroute"), false);
  const gen = transformed.request.generationConfig;
  assert.equal(gen.topK, 7);
  assert.equal(gen.responseMimeType, "application/json");
  assert.deepEqual(gen.responseJsonSchema, PIPELINE_SCHEMA);
  assert.deepEqual(gen.thinkingConfig, { thinkingBudget: 4096, includeThoughts: true });
  assert.deepEqual(transformed.request.toolConfig.functionCallingConfig, {
    mode: "ANY",
    allowedFunctionNames: ["lookup_a", "lookup_b"],
  });
});

test("live pipeline: wrapped Cloud Code passthrough and other targets strip every marker", async () => {
  const wrapped = await new GeminiCliExecutor().transformRequest(
    "gemini-2.5-pro",
    { request: { contents: [], _omnirouteGeminiToolConfig: {} }, _omnirouteContextHandoff: true },
    false,
    { projectId: "proj-1" }
  );
  assert.equal(JSON.stringify(wrapped).includes("_omniroute"), false);
  const envelope = await prepareUpstreamBody({
    translatedBody: { request: { contents: [] }, ...pipelineBody("gemini-cli/gemini-2.5-pro") },
    modelToCall: "gemini-2.5-pro",
    provider: "gemini-cli",
    targetFormat: "gemini-cli",
    credentials: null,
  });
  assert.equal(JSON.stringify(envelope).includes("_omniroute"), false);
  const openai = await prepareUpstreamBody({
    translatedBody: pipelineBody("openai/gpt-4o"),
    modelToCall: "gpt-4o",
    provider: "openai",
    targetFormat: "openai",
    credentials: null,
  });
  assert.equal(JSON.stringify(openai).includes("_omniroute"), false);
});
