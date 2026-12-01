// /v1beta (agy / @google/genai) parity — Round 1 review remediation regressions:
//   - P2-1: Gemini replay metadata (thoughtSignature / thought_signature /
//     reasoning_signature) never reaches OpenAI, Anthropic, Responses or Cursor
//     payloads, while Gemini / Antigravity / gemini-cli egress keeps it;
//   - P2-2: snake_case `function_call` starts a new tool-call round like camelCase;
//   - P2-3: interleaved text and media keep their order (ingress + Gemini egress);
//   - P2-4: candidateCount > 1 (OpenAI `n`) → one Gemini candidate per choice,
//     streaming and non-streaming, with per-choice tool-call accumulation;
//   - P2-5: the live non-streaming SSE collector caches signatures under the
//     connection namespace (`signatureNamespace`);
//   - P3-1: gemini-cli thinkingBudget hint is capped and skipped on gemma-4*.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-v1beta-agy-remed-"));

const { convertGeminiToInternal } =
  await import("../../src/app/api/v1beta/models/[...path]/convertGeminiToInternal.ts");
const { openaiToGeminiRequest, openaiToAntigravityRequest } =
  await import("../../open-sse/translator/request/openai-to-gemini.ts");
const { translateChatRequestToGeminiCli } =
  await import("../../open-sse/translator/request/geminiCli.ts");
const { readGeminiCliThinkingHint } =
  await import("../../open-sse/translator/request/geminiCli/v1betaParity.ts");
const { filterToOpenAIFormat } = await import("../../open-sse/translator/helpers/openaiHelper.ts");
const { translateRequest } = await import("../../open-sse/translator/index.ts");
const { FORMATS } = await import("../../open-sse/translator/formats.ts");
const { openAIChunkToGeminiChunk, transformOpenAISSEToGeminiSSE, convertOpenAIResponseToGemini } =
  await import("../../open-sse/translator/response/openai-to-gemini-sse.ts");
const { parseNonStreamingResponseBody } =
  await import("../../open-sse/handlers/chatCore/nonStreamingResponseParse.ts");
const { parseNonStreamingSSEPayload } =
  await import("../../open-sse/handlers/chatCore/nonStreamingSse.ts");
const {
  clearGeminiThoughtSignatures,
  getGeminiThoughtSignature,
  isValidBasicGeminiThoughtSignature,
  setGeminiThoughtSignatureMode,
} = await import("../../open-sse/services/geminiThoughtSignatureStore.ts");

// Loosely-typed view of translated payloads for deep assertions.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>;

test.beforeEach(() => clearGeminiThoughtSignatures());

const user = (text: string) => ({ role: "user", parts: [{ text }] });

/** Structurally valid (basic + full) Gemini thought signature, distinct per `n`. */
function realSig(n: number): string {
  return `R${Buffer.from([0x12, 0x03, 0x0a, 0x01, n]).toString("base64")}`;
}

function ingress(body: Json, model = "gemini/gemini-3-pro-preview"): Json {
  return convertGeminiToInternal(body as never, model, false) as Json;
}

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
// P2-1: Gemini replay metadata never reaches non-Gemini upstreams
// ---------------------------------------------------------------------------

const SIG_KEYS = new Set(["thoughtSignature", "thought_signature", "reasoning_signature"]);

/** Every path at which a Gemini signature key appears, anywhere in the payload. */
function findSignatureKeys(value: unknown, at = "$", found: string[] = []): string[] {
  if (Array.isArray(value)) {
    value.forEach((item, i) => findSignatureKeys(item, `${at}[${i}]`, found));
  } else if (value && typeof value === "object") {
    for (const [key, child] of Object.entries(value)) {
      if (SIG_KEYS.has(key)) found.push(`${at}.${key}`);
      findSignatureKeys(child, `${at}.${key}`, found);
    }
  }
  return found;
}

const SIG_THOUGHT = realSig(1);
const SIG_CALL = realSig(2);
const SIG_TEXT = realSig(3);
const SIG_MEDIA = realSig(4);

/** Multi-turn signed /v1beta conversation: thought + signed call, response, signed text. */
function signedInternal(model: string): Json {
  return ingress(
    {
      contents: [
        user("find x"),
        {
          role: "model",
          parts: [
            { text: "plan", thought: true, thoughtSignature: SIG_THOUGHT },
            { functionCall: { name: "lookup", args: { q: "x" } }, thoughtSignature: SIG_CALL },
          ],
        },
        { role: "user", parts: [{ functionResponse: { name: "lookup", response: { r: 1 } } }] },
        user("thanks"),
        { role: "model", parts: [{ text: "Found it.", thoughtSignature: SIG_TEXT }] },
        user("show it"),
        {
          role: "model",
          parts: [
            { text: "why", thought: true, thought_signature: SIG_MEDIA },
            { text: "Here:" },
            { inlineData: { mimeType: "image/png", data: "QUJD" } },
          ],
        },
        user("great"),
      ],
      tools: [{ functionDeclarations: [{ name: "lookup", parameters: { type: "object" } }] }],
    },
    model
  );
}

test("P2-1: ingress still records the signatures for Gemini-family egress", () => {
  const body = signedInternal("openai/gpt-4o");
  const assistants = body.messages.filter((m: Json) => m.role === "assistant");
  assert.equal(assistants[0].reasoning_signature, SIG_THOUGHT);
  assert.equal(assistants[0].tool_calls[0].thoughtSignature, SIG_CALL);
  assert.equal(assistants[1].reasoning_signature, SIG_TEXT);
  assert.equal(assistants[2].reasoning_signature, SIG_MEDIA);
  assert.ok(Array.isArray(assistants[2].content), "media turn uses array content");
});

test("P2-1: filterToOpenAIFormat strips every signature key (with and without replay)", () => {
  for (const preserveReasoningContent of [false, true]) {
    const body = signedInternal("openai/gpt-4o");
    const original = body.messages.map((m: Json) => m);
    const originalCall = original[1].tool_calls[0];
    const out = filterToOpenAIFormat(body, { preserveReasoningContent }) as Json;
    assert.deepEqual(
      findSignatureKeys(out),
      [],
      `preserveReasoningContent=${preserveReasoningContent}`
    );
    const callTurn = out.messages.find((m: Json) => m.tool_calls);
    assert.equal(callTurn.tool_calls[0].function.name, "lookup", "tool call kept");
    assert.equal(
      callTurn.reasoning_content === "plan",
      preserveReasoningContent,
      "reasoning_content policy unchanged"
    );
    // Caller-owned message / tool-call objects are not mutated in place.
    assert.equal(originalCall.thoughtSignature, SIG_CALL);
    assert.equal(original[1].reasoning_signature, SIG_THOUGHT);
  }
});

test("P2-1: OpenAI, Anthropic, Responses, Cursor and Kiro egress carry no signature keys", () => {
  for (const [label, target, model] of [
    ["openai", FORMATS.OPENAI, "gpt-4o"],
    ["claude", FORMATS.CLAUDE, "claude-sonnet-4-5"],
    ["responses", FORMATS.OPENAI_RESPONSES, "gpt-5"],
    ["cursor", FORMATS.CURSOR, "gpt-4o"],
    ["kiro", FORMATS.KIRO, "claude-sonnet-4-5"],
  ] as const) {
    const translated = translateRequest(
      FORMATS.OPENAI,
      target,
      model,
      signedInternal(`x/${model}`),
      false
    );
    assert.deepEqual(findSignatureKeys(translated), [], `${label}: signature key leaked`);
  }
});

function functionCallParts(contents: Json[]): Json[] {
  return contents.flatMap((c: Json) => (c.parts ?? []).filter((p: Json) => p.functionCall));
}

test("P2-1 control: Gemini, Antigravity and gemini-cli egress keep thoughtSignature", () => {
  assert.ok(isValidBasicGeminiThoughtSignature(SIG_CALL), "fixture signature is well-formed");
  // Client-echoed signatures are honored in bypass mode (enabled mode trusts the cache).
  setGeminiThoughtSignatureMode("bypass");
  const model = "gemini-3-pro-preview";
  const gemini = openaiToGeminiRequest(model, signedInternal(`gemini/${model}`), false) as Json;
  assert.equal(functionCallParts(gemini.contents)[0].thoughtSignature, SIG_CALL);

  const agy = openaiToAntigravityRequest(model, signedInternal(`antigravity/${model}`), false, {
    projectId: "p",
  }) as Json;
  assert.equal(functionCallParts(agy.request.contents)[0].thoughtSignature, SIG_CALL);

  const cli = translateChatRequestToGeminiCli(
    { ...signedInternal(`gemini-cli/${model}`), model },
    { projectId: "p" }
  );
  const cliContents = (cli.body.request as Json).contents;
  assert.equal(functionCallParts(cliContents)[0].thoughtSignature, SIG_CALL);
});

// ---------------------------------------------------------------------------
// P2-2: snake_case function_call starts a new tool-call round
// ---------------------------------------------------------------------------

function toolCallIdsOf(messages: Json[]): string[] {
  return messages.filter((m) => m.tool_calls).map((m) => m.tool_calls[0].id);
}

test("P2-2: later snake_case function_call/function_response pair with each other", () => {
  const out = ingress({
    contents: [
      user("q"),
      { role: "model", parts: [{ functionCall: { name: "lookup", args: { n: 1 } } }] },
      user("never mind that, try again"),
      { role: "model", parts: [{ function_call: { name: "lookup", args: { n: 2 } } }] },
      { role: "user", parts: [{ function_response: { name: "lookup", response: { ok: 2 } } }] },
    ],
  });
  const [id1, id2] = toolCallIdsOf(out.messages);
  assert.ok(id1 && id2 && id1 !== id2, "each call gets its own generated id");
  const tool = out.messages.find((m: Json) => m.role === "tool");
  assert.equal(tool.tool_call_id, id2);
  assert.notEqual(tool.tool_call_id, id1);
});

test("P2-2: snake_case rounds with a camelCase functionResponse pair correctly", () => {
  const out = ingress({
    contents: [
      user("q"),
      { role: "model", parts: [{ function_call: { name: "lookup", args: { n: 1 } } }] },
      user("again"),
      { role: "model", parts: [{ function_call: { name: "lookup", args: { n: 2 } } }] },
      { role: "user", parts: [{ functionResponse: { name: "lookup", response: { ok: 2 } } }] },
    ],
  });
  const [id1, id2] = toolCallIdsOf(out.messages);
  assert.notEqual(id1, id2);
  const tool = out.messages.find((m: Json) => m.role === "tool");
  assert.equal(tool.tool_call_id, id2);
});

// ---------------------------------------------------------------------------
// P2-3: interleaved text and media keep their order
// ---------------------------------------------------------------------------

const IMAGE_A = { inlineData: { mimeType: "image/png", data: "QUFB" } };
const IMAGE_B = { inlineData: { mimeType: "image/jpeg", data: "QkJC" } };
const INTERLEAVED = [{ text: "Caption A" }, IMAGE_A, { text: "Caption B" }, IMAGE_B];
const EXPECTED_INTERNAL = [
  { type: "text", text: "Caption A" },
  { type: "image_url", image_url: { url: "data:image/png;base64,QUFB" } },
  { type: "text", text: "Caption B" },
  { type: "image_url", image_url: { url: "data:image/jpeg;base64,QkJC" } },
];
const EXPECTED_GEMINI_PARTS = [
  { text: "Caption A" },
  { inlineData: { mimeType: "image/png", data: "QUFB" } },
  { text: "Caption B" },
  { inlineData: { mimeType: "image/jpeg", data: "QkJC" } },
];

function interleavedBody(): Json {
  return ingress({
    contents: [
      { role: "user", parts: INTERLEAVED },
      { role: "model", parts: INTERLEAVED },
      user("which caption matches the second image?"),
    ],
  });
}

test("P2-3: ingress keeps interleaved text/media order on user and model turns", () => {
  const out = interleavedBody();
  assert.deepEqual(out.messages[0], { role: "user", content: EXPECTED_INTERNAL });
  assert.deepEqual(out.messages[1], { role: "assistant", content: EXPECTED_INTERNAL });
});

test("P2-3: fileData interleaving keeps order too", () => {
  const out = ingress({
    contents: [
      {
        role: "user",
        parts: [
          { text: "Doc:" },
          { fileData: { mimeType: "application/pdf", fileUri: "gs://b/a.pdf" } },
          { text: "Photo:" },
          { text: "(front)" },
          IMAGE_B,
          { text: "" },
        ],
      },
    ],
  });
  assert.deepEqual(out.messages[0].content, [
    { type: "text", text: "Doc:" },
    { type: "file_url", file_url: { url: "gs://b/a.pdf" }, mime_type: "application/pdf" },
    { type: "text", text: "Photo:\n(front)" },
    { type: "image_url", image_url: { url: "data:image/jpeg;base64,QkJC" } },
  ]);
});

test("P2-3: text-only multi-part content stays a plain string", () => {
  const out = ingress({
    contents: [{ role: "user", parts: [{ text: "Line 1" }, { text: "Line 2" }] }],
  });
  assert.equal(out.messages[0].content, "Line 1\nLine 2");
});

test("P2-3: Gemini, Antigravity and gemini-cli egress keep the interleaved order", () => {
  const model = "gemini-2.5-pro";
  const gemini = openaiToGeminiRequest(model, interleavedBody(), false) as Json;
  assert.deepEqual(gemini.contents[0], { role: "user", parts: EXPECTED_GEMINI_PARTS });
  assert.deepEqual(gemini.contents[1], { role: "model", parts: EXPECTED_GEMINI_PARTS });

  const agy = openaiToAntigravityRequest(model, interleavedBody(), false, {
    projectId: "p",
  }) as Json;
  assert.deepEqual(agy.request.contents[0].parts, EXPECTED_GEMINI_PARTS);
  assert.deepEqual(agy.request.contents[1].parts, EXPECTED_GEMINI_PARTS);

  const cli = translateChatRequestToGeminiCli({ ...interleavedBody(), model }, { projectId: "p" });
  const cliContents = (cli.body.request as Json).contents;
  assert.deepEqual(cliContents[0].parts, EXPECTED_GEMINI_PARTS);
  assert.deepEqual(cliContents[1].parts, EXPECTED_GEMINI_PARTS);
});

// ---------------------------------------------------------------------------
// P2-4: candidateCount > 1 → one Gemini candidate per OpenAI choice
// ---------------------------------------------------------------------------

test("P2-4: non-streaming converts every choice into its own candidate", async () => {
  const response = Response.json({
    model: "m",
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: "Answer A",
          reasoning_content: "think A",
          reasoning_signature: "sig-ra",
          tool_calls: [
            {
              id: "call-a",
              type: "function",
              function: { name: "fa", arguments: '{"x":1}' },
              thought_signature: "sig-a",
            },
          ],
        },
        finish_reason: "tool_calls",
      },
      {
        index: 1,
        message: {
          role: "assistant",
          content: "Answer B",
          reasoning_content: "think B",
          tool_calls: [
            {
              id: "call-b",
              type: "function",
              function: { name: "fb", arguments: '{"y":2}' },
              thoughtSignature: "sig-b",
            },
          ],
        },
        finish_reason: "length",
      },
    ],
    usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 },
  });
  const out = (await (await convertOpenAIResponseToGemini(response, "m")).json()) as Json;
  assert.equal(out.candidates.length, 2);
  assert.deepEqual(out.candidates[0], {
    content: {
      role: "model",
      parts: [
        { text: "think A", thought: true, thoughtSignature: "sig-ra" },
        { text: "Answer A" },
        { thoughtSignature: "sig-a", functionCall: { id: "call-a", name: "fa", args: { x: 1 } } },
      ],
    },
    finishReason: "STOP",
    index: 0,
  });
  assert.deepEqual(out.candidates[1], {
    content: {
      role: "model",
      parts: [
        { text: "think B", thought: true },
        { text: "Answer B" },
        { thoughtSignature: "sig-b", functionCall: { id: "call-b", name: "fb", args: { y: 2 } } },
      ],
    },
    finishReason: "MAX_TOKENS",
    index: 1,
  });
  assert.deepEqual(out.usageMetadata, {
    promptTokenCount: 3,
    candidatesTokenCount: 4,
    totalTokenCount: 7,
  });

  const hidden = (await (
    await convertOpenAIResponseToGemini(
      Response.json({
        choices: [
          { message: { content: "a", reasoning_content: "r" }, finish_reason: "stop" },
          { message: { content: "b", reasoning_content: "r" }, finish_reason: "stop" },
        ],
      }),
      "m",
      { includeThoughts: false }
    )
  ).json()) as Json;
  assert.deepEqual(
    hidden.candidates.map((c: Json) => [c.index, c.content.parts]),
    [
      [0, [{ text: "a" }]],
      [1, [{ text: "b" }]],
    ]
  );
});

/** Two choices streaming fragmented tool calls (both at tc.index 0), interleaved. */
const MULTI_CHOICE_CHUNKS: Json[] = [
  {
    choices: [
      { index: 0, delta: { role: "assistant" } },
      { index: 1, delta: { role: "assistant" } },
    ],
  },
  {
    choices: [
      {
        index: 0,
        delta: {
          tool_calls: [
            {
              index: 0,
              id: "call-a",
              function: { name: "fa", arguments: '{"x"' },
              thoughtSignature: "sig-a",
            },
          ],
        },
      },
      {
        index: 1,
        delta: {
          tool_calls: [
            {
              index: 0,
              id: "call-b",
              function: { name: "fb", arguments: '{"y"' },
              thought_signature: "sig-b",
            },
          ],
        },
      },
    ],
  },
  {
    choices: [
      { index: 1, delta: { tool_calls: [{ index: 0, function: { arguments: ':"two"}' } }] } },
    ],
  },
  {
    choices: [
      {
        index: 0,
        delta: { tool_calls: [{ index: 0, function: { arguments: ":1}" } }] },
        finish_reason: "tool_calls",
      },
    ],
  },
  { choices: [{ index: 1, delta: { content: "done" }, finish_reason: "length" }] },
  { choices: [], usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 } },
];

const CALL_A = {
  thoughtSignature: "sig-a",
  functionCall: { id: "call-a", name: "fa", args: { x: 1 } },
};
const CALL_B = {
  thoughtSignature: "sig-b",
  functionCall: { id: "call-b", name: "fb", args: { y: "two" } },
};

test("P2-4: streaming chunks keep per-choice tool calls, indices and finish reasons", () => {
  const state = {};
  const out = MULTI_CHOICE_CHUNKS.map((chunk) =>
    openAIChunkToGeminiChunk(chunk as never, "m", state)
  );
  assert.equal(out[0], null, "role-only deltas for both choices are skipped");
  assert.equal(out[1], null, "tool-call fragments wait for finish_reason");
  assert.equal(out[2], null);
  assert.deepEqual(out[3]!.candidates, [
    { content: { role: "model", parts: [CALL_A] }, index: 0, finishReason: "STOP" },
  ]);
  assert.deepEqual(out[4]!.candidates, [
    {
      content: { role: "model", parts: [{ text: "done" }, CALL_B] },
      index: 1,
      finishReason: "MAX_TOKENS",
    },
  ]);
  assert.deepEqual(out[5], {
    usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 3, totalTokenCount: 5 },
    modelVersion: "m",
  });
});

test("P2-4: one chunk finishing several choices emits every candidate + usage", () => {
  const state = {};
  openAIChunkToGeminiChunk(MULTI_CHOICE_CHUNKS[1] as never, "m", state);
  openAIChunkToGeminiChunk(MULTI_CHOICE_CHUNKS[2] as never, "m", state);
  const out = openAIChunkToGeminiChunk(
    {
      choices: [
        {
          index: 0,
          delta: { tool_calls: [{ index: 0, function: { arguments: ":1}" } }] },
          finish_reason: "tool_calls",
        },
        { index: 1, delta: { content: "B" }, finish_reason: "stop" },
      ],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    } as never,
    "m",
    state
  );
  assert.deepEqual(
    out!.candidates!.map((c) => [c.index, c.finishReason, c.content.parts]),
    [
      [0, "STOP", [CALL_A]],
      [1, "STOP", [{ text: "B" }, CALL_B]],
    ]
  );
  assert.deepEqual(out!.usageMetadata, {
    promptTokenCount: 1,
    candidatesTokenCount: 1,
    totalTokenCount: 2,
  });
});

test("P2-4: transformOpenAISSEToGeminiSSE streams both candidates without cross-talk", async () => {
  const events = await readEvents(
    transformOpenAISSEToGeminiSSE(
      sse([...MULTI_CHOICE_CHUNKS.map((c) => JSON.stringify(c)), "[DONE]"]),
      "m"
    )
  );
  const partsByIndex = new Map<number, Json[]>();
  const finishByIndex = new Map<number, string>();
  for (const event of events) {
    for (const candidate of event.candidates ?? []) {
      partsByIndex.set(candidate.index, [
        ...(partsByIndex.get(candidate.index) ?? []),
        ...candidate.content.parts,
      ]);
      if (candidate.finishReason) finishByIndex.set(candidate.index, candidate.finishReason);
    }
  }
  assert.deepEqual(partsByIndex.get(0), [CALL_A]);
  assert.deepEqual(partsByIndex.get(1), [{ text: "done" }, CALL_B]);
  assert.deepEqual(
    [...finishByIndex],
    [
      [0, "STOP"],
      [1, "MAX_TOKENS"],
    ]
  );
  assert.equal(events.filter((e) => e.usageMetadata).length, 1, "usage emitted once");
});

test("P2-4: partial usage on an intermediate delta never suppresses the trailing usage", () => {
  const state: { usageEmitted?: boolean } = {};
  const partial = { prompt_tokens: 2, completion_tokens: 0, total_tokens: 2 };
  const roleOnly = { choices: [{ index: 0, delta: { role: "assistant" } }], usage: partial };
  const toolFragment = {
    choices: [
      {
        index: 0,
        delta: { tool_calls: [{ index: 0, id: "c", function: { name: "f" } }] },
        finish_reason: null,
      },
    ],
    usage: partial,
  };
  assert.equal(openAIChunkToGeminiChunk(roleOnly as never, "m", state), null);
  assert.equal(openAIChunkToGeminiChunk(toolFragment as never, "m", state), null);
  assert.equal(state.usageEmitted, undefined, "intermediate usage must not burn the flag");
  const trailing = openAIChunkToGeminiChunk(
    { choices: [], usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 } } as never,
    "m",
    state
  );
  assert.deepEqual(trailing, {
    usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 3, totalTokenCount: 5 },
    modelVersion: "m",
  });
  assert.equal(state.usageEmitted, true);
});

// ---------------------------------------------------------------------------
// P2-5: non-streaming SSE collection caches signatures under the connection
// ---------------------------------------------------------------------------

const TURN1_SIG = realSig(9);
const FORGED_SIG = realSig(10);

function antigravityToolCallSse(): Response {
  return sse([
    JSON.stringify({
      response: {
        candidates: [
          {
            content: {
              role: "model",
              parts: [
                {
                  functionCall: { id: "fc-ns", name: "lookup", args: { q: "x" } },
                  thoughtSignature: TURN1_SIG,
                },
              ],
            },
            finishReason: "STOP",
          },
        ],
      },
    }),
  ]);
}

function turn2Body(toolCallId: string): Json {
  return {
    model: "gemini-3-pro-preview",
    messages: [
      { role: "user", content: "find x" },
      {
        role: "assistant",
        content: "",
        tool_calls: [
          {
            id: toolCallId,
            type: "function",
            function: { name: "lookup", arguments: '{"q":"x"}' },
            thoughtSignature: FORGED_SIG,
          },
        ],
      },
      { role: "tool", tool_call_id: toolCallId, content: '{"r":1}' },
    ],
  };
}

test("P2-5: parseNonStreamingResponseBody caches the Turn-1 signature per connection", async () => {
  const parsed = await parseNonStreamingResponseBody({
    providerResponse: antigravityToolCallSse(),
    upstreamStream: true,
    providerHeaders: null,
    finalBody: null,
    targetFormat: FORMATS.ANTIGRAVITY,
    model: "gemini-3-pro",
    signatureNamespace: "conn-1",
  });
  assert.equal(parsed.kind, "ok");
  if (parsed.kind !== "ok") return;
  const toolCall = (parsed.responseBody as Json).choices[0].message.tool_calls[0];
  assert.equal(toolCall.id, "fc-ns");
  assert.equal(getGeminiThoughtSignature("conn-1:fc-ns"), TURN1_SIG);
  assert.equal(getGeminiThoughtSignature("fc-ns"), null, "no un-namespaced copy");

  // Turn 2 (default "enabled" mode ignores the forged client signature): conn-1 hits
  // the cache, conn-2 must not see conn-1's signature.
  const hit = openaiToAntigravityRequest("gemini-3-pro-preview", turn2Body("fc-ns"), false, {
    projectId: "p",
    _signatureNamespace: "conn-1",
  }) as Json;
  assert.equal(functionCallParts(hit.request.contents)[0].thoughtSignature, TURN1_SIG);
  const geminiHit = openaiToGeminiRequest("gemini-3-pro-preview", turn2Body("fc-ns"), false, {
    _signatureNamespace: "conn-1",
  }) as Json;
  assert.equal(functionCallParts(geminiHit.contents)[0].thoughtSignature, TURN1_SIG);

  const miss = openaiToAntigravityRequest("gemini-3-pro-preview", turn2Body("fc-ns"), false, {
    projectId: "p",
    _signatureNamespace: "conn-2",
  });
  const missJson = JSON.stringify(miss);
  assert.equal(missJson.includes(TURN1_SIG), false, "conn-2 never receives conn-1's signature");
  assert.equal(missJson.includes(FORGED_SIG), false, "forged client signature ignored");
});

test("P2-5: parseNonStreamingSSEPayload forwards the namespace to the Gemini parser", () => {
  const raw = `data: ${JSON.stringify({
    candidates: [
      {
        content: {
          parts: [
            { functionCall: { id: "fc-sse", name: "f", args: {} }, thoughtSignature: "sig-sse" },
          ],
        },
        finishReason: "STOP",
      },
    ],
  })}\n\n`;
  const parsed = parseNonStreamingSSEPayload(raw, FORMATS.GEMINI, "m", "conn-sse");
  assert.equal(parsed?.format, FORMATS.GEMINI);
  assert.equal(getGeminiThoughtSignature("conn-sse:fc-sse"), "sig-sse");
  // Default (no namespace) keeps the historical un-namespaced key.
  parseNonStreamingSSEPayload(raw.replace("fc-sse", "fc-plain"), FORMATS.GEMINI, "m");
  assert.equal(getGeminiThoughtSignature("fc-plain"), "sig-sse");
});

// ---------------------------------------------------------------------------
// P3-1: gemini-cli thinkingBudget hint capping and gemma-4* guard
// ---------------------------------------------------------------------------

const HINT = "_omnirouteGeminiThinkingConfig";

function cliThinking(model: string, hint: Json): Json | undefined {
  const { body } = translateChatRequestToGeminiCli(
    { model, messages: [{ role: "user", content: "hi" }], [HINT]: hint },
    { projectId: "p" }
  );
  return (body.request as Json).generationConfig.thinkingConfig;
}

test("P3-1: readGeminiCliThinkingHint caps an oversized thinkingBudget", () => {
  assert.deepEqual(
    readGeminiCliThinkingHint({ [HINT]: { thinkingBudget: 999999 } }, "gemini-2.5-flash"),
    {
      thinkingBudget: 24576,
      includeThoughts: true,
    }
  );
  assert.deepEqual(
    readGeminiCliThinkingHint(
      { [HINT]: { thinkingBudget: 999999 } },
      "gemini-cli/gemini-2.5-flash:thinking"
    ),
    { thinkingBudget: 24576, includeThoughts: true }
  );
  assert.deepEqual(cliThinking("gemini-2.5-flash", { thinkingBudget: 999999 }), {
    thinkingBudget: 24576,
    includeThoughts: true,
  });
  // Within the cap: forwarded exactly.
  assert.deepEqual(
    cliThinking("gemini-2.5-flash", { thinkingBudget: 4096, includeThoughts: false }),
    {
      thinkingBudget: 4096,
      includeThoughts: false,
    }
  );
});

test("P3-1: thinkingBudgetCap 0 models never receive a thinkingBudget", () => {
  assert.equal(
    readGeminiCliThinkingHint({ [HINT]: { thinkingBudget: 8192 } }, "gemini-3-flash"),
    undefined
  );
  assert.deepEqual(
    readGeminiCliThinkingHint(
      { [HINT]: { thinkingBudget: 8192, includeThoughts: true } },
      "gemini-3-flash"
    ),
    { includeThoughts: true }
  );
  const translated = cliThinking("gemini-3-flash", { thinkingBudget: 8192 });
  assert.equal(translated?.thinkingBudget, undefined, JSON.stringify(translated));
});

test("P3-1: gemma-4* models skip thinkingConfig entirely", () => {
  for (const model of ["gemma-4-31b-it", "gemini-cli/gemma-4-31b-it"]) {
    assert.equal(
      readGeminiCliThinkingHint({ [HINT]: { thinkingBudget: 1024 } }, model),
      undefined,
      model
    );
    assert.equal(
      readGeminiCliThinkingHint(
        { [HINT]: { thinkingLevel: "high", includeThoughts: true } },
        model
      ),
      undefined,
      model
    );
  }
  assert.equal(
    cliThinking("gemma-4-31b-it", { thinkingBudget: 1024, includeThoughts: true }),
    undefined
  );
});
