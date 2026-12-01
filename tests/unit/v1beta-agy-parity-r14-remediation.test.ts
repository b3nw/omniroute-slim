// /v1beta (agy / @google/genai) parity — Round 14 review remediation regressions:
//   - R14-P2-1: Turn-1 Gemini / Antigravity → OpenAI Chat (non-streaming responseTranslator
//     and streaming gemini-to-openai) carries the Gemini `thoughtSignature` as
//     `reasoning_details: [{ type: "reasoning.encrypted", signature }]`. When an OpenAI Chat
//     client echoes that assistant turn and Turn 2 lands on an opaque-transport Chat target
//     (openai / xai / grok-cli / preserveEncryptedReasoning connections), the reasoning
//     input policy keeps the opaque-looking detail, so `filterToOpenAIFormat()` must strip
//     `reasoning_details` and every Gemini replay signature key before the strict
//     `/v1/chat/completions` upstream sees them (HTTP 400). Only models whose interleaved
//     field is `reasoning_details` keep the array, minus Gemini signatures. The filter and
//     `translateRequest(OPENAI → OPENAI)` never mutate the caller's body or messages.
//   Controls: /v1beta Gemini response conversion and Antigravity Turn-2 signature
//   extraction keep consuming `reasoning_details`; Responses, Claude, Cursor and Kiro
//   egress stay free of reasoning_details and Gemini signatures.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-v1beta-agy-r14-"));

const { translateNonStreamingResponse } =
  await import("../../open-sse/handlers/responseTranslator.ts");
const { geminiToOpenAIResponse } =
  await import("../../open-sse/translator/response/gemini-to-openai.ts");
const { convertOpenAIResponseToGemini, openAIChunkToGeminiChunk } =
  await import("../../open-sse/translator/response/openai-to-gemini-sse.ts");
const { applyReasoningInputPolicy } =
  await import("../../open-sse/services/reasoningInputPolicy.ts");
const { extractAssistantReasoningSignature, isClaude55Signature } =
  await import("../../open-sse/services/antigravityClaude55.ts");
const { clearGeminiThoughtSignatures } =
  await import("../../open-sse/services/geminiThoughtSignatureStore.ts");
const { openaiToAntigravityRequest } =
  await import("../../open-sse/translator/request/openai-to-gemini.ts");
const { openaiToOpenAIResponsesRequest } =
  await import("../../open-sse/translator/request/openai-responses/toResponses.ts");
const { translateRequest } = await import("../../open-sse/translator/index.ts");
const { FORMATS } = await import("../../open-sse/translator/formats.ts");
const { filterToOpenAIFormat } = await import("../../open-sse/translator/helpers/openaiHelper.ts");

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>;

test.beforeEach(() => clearGeminiThoughtSignatures());

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

const GEMINI_SIGNATURE_KEYS = [
  "thoughtSignature",
  "thought_signature",
  "reasoning_signature",
  "thinking_signature",
];
const SIGNATURE_KEYS = new Set(["signature", ...GEMINI_SIGNATURE_KEYS]);

/** Paths of every `reasoning_details` / signature key anywhere in `payload`. */
function findReplayLeaks(payload: unknown, at = "$", found: string[] = []): string[] {
  if (Array.isArray(payload)) {
    payload.forEach((item, i) => findReplayLeaks(item, `${at}[${i}]`, found));
  } else if (payload && typeof payload === "object") {
    for (const [key, value] of Object.entries(payload)) {
      if (key === "reasoning_details" || SIGNATURE_KEYS.has(key)) found.push(`${at}.${key}`);
      findReplayLeaks(value, `${at}.${key}`, found);
    }
  }
  return found;
}

/** Paths of every Gemini-only replay key (Claude `signature` on thinking blocks is legal). */
function findGeminiLeaks(payload: unknown, at = "$", found: string[] = []): string[] {
  if (Array.isArray(payload)) {
    payload.forEach((item, i) => findGeminiLeaks(item, `${at}[${i}]`, found));
  } else if (payload && typeof payload === "object") {
    for (const [key, value] of Object.entries(payload)) {
      if (key === "reasoning_details" || GEMINI_SIGNATURE_KEYS.includes(key)) {
        found.push(`${at}.${key}`);
      }
      findGeminiLeaks(value, `${at}.${key}`, found);
    }
  }
  return found;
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

function assertNoReplayLeaks(messages: unknown, label: string): void {
  assert.deepEqual(findReplayLeaks(messages), [], `${label}: reasoning_details / signature leak`);
}

const CALL = { id: "call_r14", type: "function", function: { name: "lookup", arguments: "{}" } };

const OPAQUE_TARGETS: Array<{ provider: string; model: string; policy: Json }> = [
  { provider: "openai", model: "gpt-4o", policy: {} },
  { provider: "xai", model: "grok-4", policy: {} },
  { provider: "grok-cli", model: "grok-4", policy: {} },
  {
    provider: "openai-compatible-r14-acme",
    model: "acme-chat",
    policy: { preserveEncryptedReasoning: true },
  },
];

// ---------------------------------------------------------------------------
// Turn-1 producers (left intact by the fix)
// ---------------------------------------------------------------------------

const SIG_NONSTREAM = "R14GEMINISIG-nonstream";
const SIG_ONLY = "R14GEMINISIG-signature-only";
const SIG_STREAM = "R14GEMINISIG-stream";

function geminiResponse(parts: Json[]): Json {
  return { candidates: [{ content: { role: "model", parts }, finishReason: "STOP" }] };
}

/** Non-streaming Turn 1: Gemini → OpenAI Chat completion (responseTranslator). */
function nonStreamingTurn1(parts: Json[]): { response: Json; message: Json } {
  const response = translateNonStreamingResponse(
    geminiResponse(parts),
    FORMATS.GEMINI,
    FORMATS.OPENAI,
    null,
    null,
    "conn-r14"
  ) as Json;
  return { response, message: response.choices[0].message };
}

const TURN1_VARIANTS: Array<{ name: string; sig: string; parts: Json[]; reasoning: boolean }> = [
  {
    name: "reasoning_content + signature",
    sig: SIG_NONSTREAM,
    parts: [
      { text: "plan the answer", thought: true, thoughtSignature: SIG_NONSTREAM },
      { text: "final answer" },
    ],
    reasoning: true,
  },
  {
    name: "signature-only",
    sig: SIG_ONLY,
    parts: [{ text: "", thought: true, thoughtSignature: SIG_ONLY }, { text: "final answer" }],
    reasoning: false,
  },
];

/** Streaming Turn 1: Gemini SSE chunk → OpenAI chunks → assembled assistant message. */
function streamingTurn1(): { chunks: Json[]; message: Json } {
  const state: Json = { toolCalls: new Map(), functionIndex: 0, signatureNamespace: null };
  const chunks = (geminiToOpenAIResponse(
    geminiResponse([
      { text: "stream plan", thought: true, thoughtSignature: SIG_STREAM },
      { text: "stream answer" },
    ]),
    state
  ) ?? []) as Json[];
  const message: Json = { role: "assistant" };
  let content = "";
  let reasoning = "";
  const details: Json[] = [];
  for (const chunk of chunks) {
    const delta = chunk?.choices?.[0]?.delta ?? {};
    if (typeof delta.content === "string") content += delta.content;
    if (typeof delta.reasoning_content === "string") reasoning += delta.reasoning_content;
    if (Array.isArray(delta.reasoning_details)) details.push(...delta.reasoning_details);
  }
  message.content = content;
  if (reasoning) message.reasoning_content = reasoning;
  if (details.length > 0) message.reasoning_details = details;
  return { chunks, message };
}

function turn2Body(assistant: Json, model: string): Json {
  return {
    model,
    messages: [
      { role: "user", content: "first question" },
      assistant,
      { role: "user", content: "follow-up question" },
    ],
  };
}

/** Policy (drop) → translateRequest(OPENAI → OPENAI); asserts zero leaks + zero mutation. */
function assertTurn2Clean(
  turn1: Json,
  target: { provider: string; model: string; policy: Json },
  label: string
): void {
  const turn1Snapshot = structuredClone(turn1);
  const turn1Details = turn1.reasoning_details;
  const turn1DetailItems = Array.isArray(turn1Details) ? [...turn1Details] : null;
  const body = turn2Body(turn1, target.model);
  const originalMessages = body.messages;
  const originalSnapshot = structuredClone(originalMessages);

  const policy = applyReasoningInputPolicy(body, "chat", {
    provider: target.provider,
    onIncompatibleReasoning: "drop",
    ...target.policy,
  });
  assert.equal(policy.incompatibleReasoning, false, `${label}: policy never rejects on drop`);

  const translateSnapshot = structuredClone(body);
  const translateMessages = body.messages;
  const out = translateRequest(
    FORMATS.OPENAI,
    FORMATS.OPENAI,
    target.model,
    body,
    false,
    null,
    target.provider
  ) as Json;

  assertNoReplayLeaks(out.messages, label);
  assert.ok(
    !stringsOf(out.messages).some((value) => value.startsWith("R14GEMINISIG")),
    `${label}: Gemini signature value leaked`
  );
  const assistant = out.messages.find((m: Json) => m.role === "assistant");
  assert.ok(assistant, `${label}: assistant turn kept`);
  assert.match(String(assistant.content), /answer/, `${label}: visible content kept`);

  assert.deepEqual(body, translateSnapshot, `${label}: translateRequest mutated its body`);
  assert.equal(body.messages, translateMessages, `${label}: translateRequest swapped messages`);
  assert.deepEqual(originalMessages, originalSnapshot, `${label}: caller messages mutated`);
  assert.equal(originalMessages[1], turn1, `${label}: caller message array rewritten`);
  assert.deepEqual(turn1, turn1Snapshot, `${label}: Turn-1 message mutated`);
  assert.equal(turn1.reasoning_details, turn1Details, `${label}: reasoning_details replaced`);
  if (turn1DetailItems) {
    turn1DetailItems.forEach((item, i) =>
      assert.equal(turn1Details[i], item, `${label}: reasoning_details[${i}] replaced`)
    );
  }
}

// ---------------------------------------------------------------------------
// 1. End-to-end non-streaming Gemini → OpenAI Chat → Turn-2 opaque Chat fallback
// ---------------------------------------------------------------------------

for (const variant of TURN1_VARIANTS) {
  test(`R14-P2-1 non-stream Turn 1 (${variant.name}) emits reasoning.encrypted signature`, () => {
    const { message } = nonStreamingTurn1(variant.parts);
    assert.deepEqual(message.reasoning_details, [
      { type: "reasoning.encrypted", signature: variant.sig },
    ]);
    assert.equal(typeof message.reasoning_content === "string", variant.reasoning);
  });

  for (const target of OPAQUE_TARGETS) {
    test(`R14-P2-1 non-stream (${variant.name}) → Turn 2 ${target.provider}: zero reasoning_details / signatures, zero mutation`, () => {
      const { message } = nonStreamingTurn1(variant.parts);
      assertTurn2Clean(message, target, `${variant.name}/${target.provider}`);
    });
  }

  test(`R14-P2-1 non-stream (${variant.name}): direct filterToOpenAIFormat / translateRequest never mutate the caller body`, () => {
    const { message } = nonStreamingTurn1(variant.parts);
    const body = turn2Body(message, "gpt-4o");
    const snapshot = structuredClone(body);
    const messages = body.messages;

    const filtered = filterToOpenAIFormat(body) as Json;
    assertNoReplayLeaks(filtered.messages, `${variant.name}/filter`);
    assert.deepEqual(body, snapshot, "filterToOpenAIFormat mutated the caller body");
    assert.equal(body.messages, messages, "filterToOpenAIFormat replaced body.messages");

    const translated = translateRequest(
      FORMATS.OPENAI,
      FORMATS.OPENAI,
      "gpt-4o",
      body,
      false,
      null,
      "openai"
    ) as Json;
    assertNoReplayLeaks(translated.messages, `${variant.name}/translate`);
    assert.deepEqual(body, snapshot, "translateRequest mutated the caller body");
    assert.equal(body.messages, messages, "translateRequest replaced body.messages");
    assert.equal(body.messages[1], message, "caller assistant message replaced");
  });
}

test("R14-P2-1 non-stream tool-call Turn 1 → Turn 2 openai/xai: signed tool_calls + reasoning_details stripped", () => {
  const { message } = nonStreamingTurn1([
    { text: "plan tool", thought: true, thoughtSignature: SIG_NONSTREAM },
    { functionCall: { id: "fc-r14", name: "lookup", args: {} } },
  ]);
  assert.equal(message.tool_calls[0].thought_signature, SIG_NONSTREAM);
  assert.ok(Array.isArray(message.reasoning_details));
  for (const target of OPAQUE_TARGETS.slice(0, 2)) {
    const snapshot = structuredClone(message);
    const body = {
      model: target.model,
      messages: [
        { role: "user", content: "use the tool" },
        message,
        { role: "tool", tool_call_id: "fc-r14", content: "tool output" },
      ],
    };
    applyReasoningInputPolicy(body, "chat", {
      provider: target.provider,
      onIncompatibleReasoning: "drop",
    });
    const before = structuredClone(body);
    const out = translateRequest(
      FORMATS.OPENAI,
      FORMATS.OPENAI,
      target.model,
      body,
      false,
      null,
      target.provider
    ) as Json;
    assertNoReplayLeaks(out.messages, `tool/${target.provider}`);
    const assistant = out.messages.find((m: Json) => m.role === "assistant");
    assert.equal(assistant.tool_calls[0].id, "fc-r14");
    assert.equal(assistant.tool_calls[0].function.name, "lookup");
    assert.deepEqual(body, before, `tool/${target.provider}: body mutated`);
    assert.deepEqual(message, snapshot, `tool/${target.provider}: Turn-1 message mutated`);
  }
});

// ---------------------------------------------------------------------------
// 2. End-to-end streaming Gemini → OpenAI Chat → Turn-2 opaque Chat fallback
// ---------------------------------------------------------------------------

test("R14-P2-1 streaming Turn 1 emits delta.reasoning_details with the Gemini signature", () => {
  const { chunks, message } = streamingTurn1();
  const reasoningChunk = chunks.find((c) => c?.choices?.[0]?.delta?.reasoning_details);
  assert.ok(reasoningChunk, "a chunk carries delta.reasoning_details");
  assert.deepEqual(message.reasoning_details, [
    { type: "reasoning.encrypted", signature: SIG_STREAM },
  ]);
  assert.equal(message.reasoning_content, "stream plan");
  assert.equal(message.content, "stream answer");
});

for (const target of OPAQUE_TARGETS.slice(0, 2)) {
  test(`R14-P2-1 streaming Turn 1 → Turn 2 ${target.provider}: zero reasoning_details / signatures, zero mutation`, () => {
    const { message } = streamingTurn1();
    assertTurn2Clean(message, target, `stream/${target.provider}`);
  });
}

// ---------------------------------------------------------------------------
// 3. Direct filterToOpenAIFormat matrix
// ---------------------------------------------------------------------------

const mixedDetails = (): Json[] => [
  { type: "reasoning.encrypted", signature: "sig-1" },
  { type: "reasoning.encrypted", data: "enc-1" },
  { type: "reasoning.summary", text: "sum-1" },
  { type: "reasoning.text", text: "txt-1" },
];

function matrixBody(): Json {
  return {
    model: "gpt-4o",
    messages: [
      {
        role: "system",
        content: "system prompt",
        thinking_signature: "sig-sys",
        reasoning_details: "malformed-string",
      },
      {
        role: "user",
        content: "question",
        thoughtSignature: "sig-user",
        reasoning_details: { type: "reasoning.encrypted", signature: "sig-obj" },
      },
      {
        role: "assistant",
        content: "plain answer",
        reasoning_content: "thinking",
        thinking_signature: "sig-plain",
        reasoning_signature: "sig-plain-r",
        reasoning_details: mixedDetails(),
      },
      {
        role: "assistant",
        content: null,
        thinking_signature: "sig-call",
        thought_signature: "sig-call-t",
        reasoning_details: mixedDetails(),
        tool_calls: [
          {
            ...CALL,
            thought_signature: "sig-tc",
            function: { ...CALL.function, thoughtSignature: "sig-fn" },
          },
        ],
      },
      { role: "tool", tool_call_id: CALL.id, content: "ok", reasoning_details: null },
      { role: "user", content: "next", thinking_signature: "sig-next", reasoning_details: [] },
    ],
  };
}

/** Snapshot of every reference the filter must leave alone. */
function captureRefs(body: Json) {
  return {
    snapshot: structuredClone(body),
    messages: body.messages,
    items: [...body.messages],
    details: body.messages.map((m: Json) => m.reasoning_details),
    detailItems: body.messages.map((m: Json) =>
      Array.isArray(m.reasoning_details) ? [...m.reasoning_details] : null
    ),
  };
}

function assertUntouched(body: Json, refs: ReturnType<typeof captureRefs>, label: string): void {
  assert.deepEqual(body, refs.snapshot, `${label}: caller body mutated`);
  assert.equal(body.messages, refs.messages, `${label}: body.messages replaced`);
  refs.items.forEach((msg: Json, i: number) => {
    assert.equal(body.messages[i], msg, `${label}: messages[${i}] replaced`);
    assert.equal(msg.reasoning_details, refs.details[i], `${label}: details[${i}] replaced`);
    refs.detailItems[i]?.forEach((item: Json, j: number) =>
      assert.equal(msg.reasoning_details[j], item, `${label}: details[${i}][${j}] replaced`)
    );
  });
}

test("R14-P2-1 filterToOpenAIFormat (default) strips every reasoning_details and signature key across roles", () => {
  const body = matrixBody();
  const refs = captureRefs(body);
  const out = filterToOpenAIFormat(body) as Json;

  assertNoReplayLeaks(out.messages, "default matrix");
  assert.deepEqual(
    out.messages.map((m: Json) => m.role),
    ["system", "user", "assistant", "assistant", "tool", "user"]
  );
  assert.equal(out.messages[2].content, "plain answer");
  assert.equal(out.messages[2].reasoning_content, "thinking", "plain turn keeps reasoning_content");
  assert.equal(out.messages[3].reasoning_content, undefined);
  assert.deepEqual(out.messages[3].tool_calls, [CALL]);
  assertUntouched(body, refs, "default matrix");
});

test("R14-P2-1 filterToOpenAIFormat (default) strips reasoning_details even without any signature", () => {
  const details = [{ type: "reasoning.summary", text: "display only" }];
  const msg = { role: "assistant", content: "answer", reasoning_details: details };
  const body = { messages: [{ role: "user", content: "q" }, msg] };
  const refs = captureRefs(body);
  const out = filterToOpenAIFormat(body) as Json;
  assert.equal("reasoning_details" in out.messages[1], false);
  assert.equal(out.messages[1].content, "answer");
  assertUntouched(body, refs, "summary-only");
});

test("R14-P2-1 filterToOpenAIFormat preserveReasoningDetails: all-Gemini signature items are dropped entirely", () => {
  const details = [
    { type: "reasoning.encrypted", signature: "sig-1" },
    { type: "reasoning.encrypted", thoughtSignature: "sig-2" },
    { type: "reasoning.text", thought_signature: "sig-3" },
    { type: "reasoning.encrypted", reasoning_signature: "sig-4" },
    { type: "reasoning.encrypted", thinking_signature: "sig-5" },
    { type: "reasoning.encrypted", signature: "" },
    { type: "reasoning.encrypted", id: "r1", format: "google-gemini-v1", signature: "sig-6" },
    { type: "reasoning.encrypted" },
  ];
  for (const role of ["assistant", "user"]) {
    const body = {
      messages: [
        { role: "user", content: "q" },
        { role, content: "answer", thinking_signature: "sig-msg", reasoning_details: details },
      ],
    };
    const refs = captureRefs(body);
    const out = filterToOpenAIFormat(body, { preserveReasoningDetails: true } as Json) as Json;
    assert.equal("reasoning_details" in out.messages[1], false, `${role}: details deleted`);
    assertNoReplayLeaks(out.messages, `${role}: all-Gemini`);
    assertUntouched(body, refs, `${role}: all-Gemini`);
  }
});

test("R14-P2-1 filterToOpenAIFormat preserveReasoningDetails: mixed array keeps non-Gemini payloads, strips signatures", () => {
  const summary = { type: "reasoning.summary", text: "sum-1" };
  const details = [
    { type: "reasoning.encrypted", signature: "sig-1" },
    summary,
    { type: "reasoning.encrypted", data: "opaque", signature: "sig-2" },
  ];
  for (const withToolCalls of [false, true]) {
    const assistant: Json = {
      role: "assistant",
      content: withToolCalls ? null : "answer",
      reasoning_details: details,
      ...(withToolCalls ? { tool_calls: [{ ...CALL, thought_signature: "sig-tc" }] } : {}),
    };
    const messages: Json[] = [{ role: "user", content: "q" }, assistant];
    if (withToolCalls) messages.push({ role: "tool", tool_call_id: CALL.id, content: "ok" });
    const body = { messages };
    const refs = captureRefs(body);
    const out = filterToOpenAIFormat(body, { preserveReasoningDetails: true } as Json) as Json;
    const label = `mixed/toolCalls=${withToolCalls}`;
    assert.deepEqual(
      out.messages[1].reasoning_details,
      [summary, { type: "reasoning.encrypted", data: "opaque" }],
      label
    );
    assert.equal(out.messages[1].reasoning_details[0], summary, `${label}: summary reused`);
    assert.deepEqual(findReplayLeaks(out.messages[1].reasoning_details), [], label);
    if (withToolCalls) assert.deepEqual(out.messages[1].tool_calls, [CALL], label);
    assertUntouched(body, refs, label);
  }
});

test("R14-P2-1 filterToOpenAIFormat preserveReasoningDetails: malformed non-array reasoning_details is deleted", () => {
  for (const malformed of ["string", { type: "reasoning.encrypted", data: "x" }, null, 7]) {
    const body = {
      messages: [
        { role: "user", content: "q" },
        { role: "assistant", content: "answer", reasoning_details: malformed },
      ],
    };
    const refs = captureRefs(body);
    const out = filterToOpenAIFormat(body, { preserveReasoningDetails: true } as Json) as Json;
    assert.equal("reasoning_details" in out.messages[1], false, JSON.stringify(malformed));
    assertUntouched(body, refs, `malformed ${JSON.stringify(malformed)}`);
  }
});

test("R14-P2-1 filterToOpenAIFormat preserveReasoningDetails: signature-free details keep message identity", () => {
  const details = [
    { type: "reasoning.summary", text: "sum-1" },
    { type: "reasoning.encrypted", data: "enc-1" },
  ];
  const msg = { role: "assistant", content: "answer", reasoning_details: details };
  const body = { messages: [{ role: "user", content: "q" }, msg] };
  const out = filterToOpenAIFormat(body, { preserveReasoningDetails: true } as Json) as Json;
  assert.equal(out.messages[1], msg, "clean message reused");
  assert.equal(out.messages[1].reasoning_details, details, "clean details reused");
});

test("R14-P2-1 filterToOpenAIFormat keeps exact fast-path identity for clean messages", () => {
  const userContent = [{ type: "text", text: "look" }];
  const assistantContent = [{ type: "text", text: "plain" }];
  const user = { role: "user", content: userContent };
  const assistant = { role: "assistant", content: assistantContent };
  const toolTurn = { role: "assistant", content: null, tool_calls: [CALL] };
  const tool = { role: "tool", tool_call_id: CALL.id, content: "ok" };
  const body = { messages: [user, assistant, toolTurn, tool] };
  const snapshot = structuredClone(body);
  for (const opts of [{}, { preserveReasoningDetails: true }]) {
    const out = filterToOpenAIFormat(body, opts as Json) as Json;
    assert.equal(out.messages[0], user);
    assert.equal(out.messages[0].content, userContent);
    assert.equal(out.messages[1], assistant);
    assert.equal(out.messages[1].content, assistantContent);
    assert.equal(out.messages[2], toolTurn);
    assert.equal(out.messages[2].tool_calls, toolTurn.tool_calls);
    assert.equal(out.messages[3], tool);
  }
  assert.deepEqual(body, snapshot);
});

test("R14-P2-1 filterToOpenAIFormat never mutates caller tools / tool_choice / top-level fields", () => {
  const tools = [{ name: "lookup", description: "d", input_schema: { type: "object" } }];
  const body: Json = {
    model: "gpt-4o",
    metadata: { user_id: "u" },
    max_output_tokens: 64,
    tool_choice: { type: "auto" },
    tools,
    messages: [{ role: "developer", content: "dev" }, matrixBody().messages[3]],
  };
  const snapshot = structuredClone(body);
  const out = filterToOpenAIFormat(body) as Json;
  assert.equal(out.tool_choice, "auto");
  assert.equal(out.max_tokens, 64);
  assert.equal(out.metadata, undefined);
  assert.equal(out.tools[0].type, "function");
  assert.equal(out.messages[0].role, "system");
  assertNoReplayLeaks(out.messages, "top-level");
  assert.deepEqual(body, snapshot, "caller body mutated");
  assert.equal(body.tools, tools);
});

test("R14-P2-1 filterToOpenAIFormat copy keeps non-enumerable request side channels", () => {
  const identityMap = new Map([["ns__tool", { namespace: "ns", name: "tool" }]]);
  const body: Json = { messages: [{ role: "user", content: "q" }] };
  for (const key of ["_namespaceToolIdentityMap", "_toolNameMap"]) {
    Object.defineProperty(body, key, { value: identityMap, enumerable: false, writable: true });
  }
  const out = filterToOpenAIFormat(body) as Json;
  for (const key of ["_namespaceToolIdentityMap", "_toolNameMap"]) {
    assert.equal(out[key], identityMap, `${key} carried over`);
    assert.equal(Object.keys(out).includes(key), false, `${key} stays non-enumerable`);
  }
  assert.equal(JSON.stringify(out).includes("ns__tool"), false, "side channel off the wire");
});

// ---------------------------------------------------------------------------
// 3b. translateRequest(OPENAI → OPENAI): echo-field strip is non-mutating
// ---------------------------------------------------------------------------

test("R14-P2-1 translateRequest(OPENAI → OPENAI) strips echo fields without mutating caller messages", () => {
  const assistant = {
    role: "assistant",
    content: "answer",
    reasoning_content: "thinking",
    refusal: null,
    annotations: [],
    reasoning_details: [{ type: "reasoning.summary", text: "sum" }],
  };
  const body = { model: "gpt-4o", messages: [{ role: "user", content: "q" }, assistant] };
  const snapshot = structuredClone(body);
  const out = translateRequest(
    FORMATS.OPENAI,
    FORMATS.OPENAI,
    "gpt-4o",
    body,
    false,
    null,
    "openai"
  ) as Json;
  const outAssistant = out.messages.find((m: Json) => m.role === "assistant");
  for (const field of ["reasoning_content", "annotations", "reasoning_details"]) {
    assert.equal(field in outAssistant, false, `${field} stripped`);
  }
  assert.equal(outAssistant.content, "answer");
  assert.deepEqual(body, snapshot, "caller body mutated");
  assert.equal(body.messages[1], assistant);
});

// ---------------------------------------------------------------------------
// 4. Control round-trips and cross-target checks
// ---------------------------------------------------------------------------

test("R14-P2-1 control: /v1beta non-streaming Gemini conversion keeps thoughtSignature via reasoning_details", async () => {
  const { response } = nonStreamingTurn1(TURN1_VARIANTS[0].parts);
  const gemini = (await (
    await convertOpenAIResponseToGemini(Response.json(response), "gemini-2.5-pro")
  ).json()) as Json;
  const parts = gemini.candidates[0].content.parts as Json[];
  assert.deepEqual(parts[0], {
    text: "plan the answer",
    thought: true,
    thoughtSignature: SIG_NONSTREAM,
  });
  assert.ok(parts.some((p) => p.text === "final answer"));
});

test("R14-P2-1 control: /v1beta streaming Gemini conversion keeps thoughtSignature via reasoning_details", () => {
  const { chunks } = streamingTurn1();
  const reasoningChunk = chunks.find((c) => c?.choices?.[0]?.delta?.reasoning_details);
  const gemini = openAIChunkToGeminiChunk(reasoningChunk, "gemini-2.5-pro", {}) as Json;
  assert.deepEqual(gemini.candidates[0].content.parts[0], {
    text: "stream plan",
    thought: true,
    thoughtSignature: SIG_STREAM,
  });
});

test("R14-P2-1 control: Antigravity Turn 2 still extracts the signature from reasoning_details", () => {
  const { message } = nonStreamingTurn1(TURN1_VARIANTS[0].parts);
  assert.equal(extractAssistantReasoningSignature(message), SIG_NONSTREAM);
  assert.equal(extractAssistantReasoningSignature(streamingTurn1().message), SIG_STREAM);

  const nativeSignature = Buffer.concat([
    Buffer.from([0x08, 0x04, 0x12, 0x10]),
    Buffer.from("claude-5-5-signature-payload-bytes"),
  ]).toString("base64");
  const envelope = openaiToAntigravityRequest(
    "claude-opus-5-5-high",
    {
      messages: [
        { role: "user", content: "first question" },
        {
          role: "assistant",
          content: "first answer",
          reasoning_content: "signed plan",
          reasoning_details: [{ type: "reasoning.encrypted", signature: nativeSignature }],
        },
        { role: "user", content: "follow-up" },
      ],
    },
    true,
    { accessToken: "token", projectId: "project-1" }
  ) as Json;
  const thought = (envelope.request.contents as Json[])
    .flatMap((c) => c.parts as Json[])
    .find((p) => p.thought === true);
  assert.ok(thought, "signed thought part replayed");
  assert.equal(thought.text, "signed plan");
  assert.ok(isClaude55Signature(thought.thoughtSignature));
});

test("R14-P2-1 control: OpenAI Responses egress emits zero reasoning_details / signatures", () => {
  for (const turn1 of [
    nonStreamingTurn1(TURN1_VARIANTS[0].parts).message,
    streamingTurn1().message,
  ]) {
    const body = turn2Body(turn1, "gpt-4o");
    const snapshot = structuredClone(body);
    const out = openaiToOpenAIResponsesRequest("gpt-4o", body, true, {}) as Json;
    assertNoReplayLeaks(out.input, "responses");
    assert.ok(!stringsOf(out).some((value) => value.startsWith("R14GEMINISIG")));
    assert.deepEqual(body, snapshot, "responses: caller body mutated");
  }
});

for (const [target, model] of [
  [FORMATS.CLAUDE, "claude-sonnet-4-5"],
  [FORMATS.CURSOR, "gpt-4o"],
  [FORMATS.KIRO, "claude-sonnet-4.5"],
] as const) {
  test(`R14-P2-1 control: ${target} egress of an echoed Turn-1 Gemini message has zero Gemini replay keys`, () => {
    for (const turn1 of [
      nonStreamingTurn1(TURN1_VARIANTS[0].parts).message,
      nonStreamingTurn1(TURN1_VARIANTS[1].parts).message,
      streamingTurn1().message,
    ]) {
      const out = translateRequest(
        FORMATS.OPENAI,
        target,
        model,
        structuredClone(turn2Body(turn1, model)),
        false,
        { projectId: "p" }
      ) as Json;
      assert.deepEqual(findGeminiLeaks(out), [], `${target}: Gemini replay key leaked`);
      assert.ok(
        !stringsOf(out).some((value) => value.startsWith("R14GEMINISIG")),
        `${target}: Gemini signature value leaked`
      );
    }
  });
}
