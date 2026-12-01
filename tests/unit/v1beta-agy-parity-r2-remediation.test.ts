// /v1beta (agy / @google/genai) parity — Round 2 review remediation regressions:
//   - R2-P2-1: candidateCount > 1 is never forwarded to single-candidate Gemini,
//     Antigravity or gemini-cli upstreams (their decoders only read candidates[0]),
//     while candidateCount: 1 still is, and OpenAI-compatible targets keep `n`
//     plus the multi-choice → multi-candidate response conversion;
//   - R2-P2-2: extra text/media sharing a content with a functionResponse is
//     deferred until every parallel tool response of the round is emitted, so the
//     `tool` block stays contiguous after the assistant tool_calls turn.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-v1beta-agy-r2-"));

const { convertGeminiToInternal } =
  await import("../../src/app/api/v1beta/models/[...path]/convertGeminiToInternal.ts");
const { translateChatRequestToGeminiCli } =
  await import("../../open-sse/translator/request/geminiCli.ts");
const { translateRequest } = await import("../../open-sse/translator/index.ts");
const { FORMATS } = await import("../../open-sse/translator/formats.ts");
const { openAIChunkToGeminiChunk, convertOpenAIResponseToGemini } =
  await import("../../open-sse/translator/response/openai-to-gemini-sse.ts");
const { clearGeminiThoughtSignatures, setGeminiThoughtSignatureMode } =
  await import("../../open-sse/services/geminiThoughtSignatureStore.ts");

// Loosely-typed view of translated payloads for deep assertions.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>;

const user = (text: string) => ({ role: "user", parts: [{ text }] });
const fc = (id: string, name: string, args: Json = {}) => ({ functionCall: { id, name, args } });
/** Structurally valid Gemini thought signature, distinct per `n`. */
const realSig = (n: number) => `R${Buffer.from([0x12, 0x03, 0x0a, 0x01, n]).toString("base64")}`;
// Gemini egress replays unsigned call history as text, so sign the parallel calls.
const signedFc = (id: string, name: string, n: number) => ({
  ...fc(id, name),
  thoughtSignature: realSig(n),
});
const fr = (id: string, name: string, response: Json = { ok: true }) => ({
  functionResponse: { id, name, response },
});

function ingress(body: Json, model = "gemini/gemini-3-pro-preview"): Json {
  return convertGeminiToInternal(body as never, model, false) as Json;
}

// ---------------------------------------------------------------------------
// R2-P2-1: candidateCount > 1 never reaches single-candidate Gemini-family targets
// ---------------------------------------------------------------------------

function samplingBody(candidateCount: number): Json {
  return ingress({
    contents: [user("hi")],
    generationConfig: { candidateCount, seed: 7, presencePenalty: 0.3, frequencyPenalty: 0.4 },
  });
}

/** generationConfig emitted for each Gemini-family target. */
function geminiFamilyConfigs(body: Json): Array<[string, Json]> {
  const gemini = translateRequest(
    FORMATS.OPENAI,
    FORMATS.GEMINI,
    "gemini-2.5-pro",
    structuredClone(body),
    false
  ) as Json;
  const agy = translateRequest(
    FORMATS.OPENAI,
    FORMATS.ANTIGRAVITY,
    "gemini-3-pro-preview",
    structuredClone(body),
    false,
    { projectId: "p" }
  ) as Json;
  const cli = translateChatRequestToGeminiCli({
    ...structuredClone(body),
    model: "gemini-2.5-pro",
  }).body as Json;
  return [
    ["gemini", gemini.generationConfig],
    ["antigravity", agy.request.generationConfig],
    ["gemini-cli", cli.request.generationConfig],
  ];
}

test("R2-P2-1: candidateCount 3 is omitted on Gemini, Antigravity and gemini-cli", () => {
  const body = samplingBody(3);
  assert.equal(body.n, 3, "ingress still records the portable n");
  for (const [label, gc] of geminiFamilyConfigs(body)) {
    assert.equal("candidateCount" in gc, false, `${label}: candidateCount must be omitted`);
    assert.equal(gc.seed, 7, `${label}: seed`);
    assert.equal(gc.presencePenalty, 0.3, `${label}: presencePenalty`);
    assert.equal(gc.frequencyPenalty, 0.4, `${label}: frequencyPenalty`);
  }
});

test("R2-P2-1: candidateCount 1 is still forwarded; Antigravity Claude strips it", () => {
  for (const [label, gc] of geminiFamilyConfigs(samplingBody(1))) {
    assert.equal(gc.candidateCount, 1, `${label}: candidateCount 1`);
  }
  const claude = translateRequest(
    FORMATS.OPENAI,
    FORMATS.ANTIGRAVITY,
    "claude-sonnet-4-5",
    samplingBody(1),
    false,
    { projectId: "p" }
  ) as Json;
  const gc = claude.request.generationConfig;
  for (const key of ["candidateCount", "seed", "presencePenalty", "frequencyPenalty"]) {
    assert.equal(key in gc, false, `antigravity claude: ${key}`);
  }
});

test("R2-P2-1: non-integer / zero n never becomes candidateCount", () => {
  for (const n of [0, 2.5, -1]) {
    const gc = translateRequest(
      FORMATS.OPENAI,
      FORMATS.GEMINI,
      "gemini-2.5-pro",
      { messages: [{ role: "user", content: "hi" }], n },
      false
    ).generationConfig as Json;
    assert.equal("candidateCount" in gc, false, `n=${n}`);
  }
});

test("R2-P2-1 control: OpenAI targets keep n: 3 and responses keep every choice", async () => {
  const body = samplingBody(3);
  assert.equal(body.n, 3);
  const openai = translateRequest(FORMATS.OPENAI, FORMATS.OPENAI, "gpt-4o", body, false) as Json;
  assert.equal(openai.n, 3);

  const choices = [0, 1, 2].map((index) => ({
    index,
    message: { role: "assistant", content: `answer ${index}` },
    finish_reason: "stop",
  }));
  const buffered = (await (
    await convertOpenAIResponseToGemini(Response.json({ model: "m", choices }), "m")
  ).json()) as Json;
  assert.equal(buffered.candidates.length, 3);
  assert.deepEqual(
    buffered.candidates.map((c: Json) => [c.index, c.content.parts[0].text]),
    [
      [0, "answer 0"],
      [1, "answer 1"],
      [2, "answer 2"],
    ]
  );

  const chunk = openAIChunkToGeminiChunk(
    {
      choices: [0, 1, 2].map((index) => ({
        index,
        delta: { content: `delta ${index}` },
        finish_reason: "stop",
      })),
    } as never,
    "m",
    {}
  ) as Json;
  assert.equal(chunk.candidates.length, 3);
  assert.deepEqual(
    chunk.candidates.map((c: Json) => c.index),
    [0, 1, 2]
  );
});

// ---------------------------------------------------------------------------
// R2-P2-2: parallel tool responses stay contiguous; extra content is deferred
// ---------------------------------------------------------------------------

/** Compact role/tool-call shape of the internal message list. */
function shape(messages: Json[]): string[] {
  return messages.map((m) => {
    if (m.role === "tool") return `tool(${m.tool_call_id})`;
    if (m.tool_calls) return `${m.role}(${m.tool_calls.map((t: Json) => t.id).join(",")})`;
    const content = Array.isArray(m.content)
      ? m.content.map((p: Json) => (p.type === "text" ? p.text : p.type)).join("+")
      : m.content;
    return `${m.role}:${content}`;
  });
}

const PARALLEL_NOTE = {
  contents: [
    user("go"),
    { role: "model", parts: [signedFc("call_a", "fa", 1), signedFc("call_b", "fb", 2)] },
    { role: "user", parts: [fr("call_a", "fa"), { text: "note" }] },
    { role: "user", parts: [fr("call_b", "fb")] },
  ],
};

test("R2-P2-2: fr(A)+text then fr(B) → tool(A), tool(B), then the deferred note", () => {
  const out = ingress(PARALLEL_NOTE);
  assert.deepEqual(shape(out.messages), [
    "user:go",
    "assistant(call_a,call_b)",
    "tool(call_a)",
    "tool(call_b)",
    "user:note",
  ]);
});

test("R2-P2-2: OpenAI egress keeps the tool block contiguous before the note", () => {
  const out = translateRequest(
    FORMATS.OPENAI,
    FORMATS.OPENAI,
    "gpt-4o",
    ingress(PARALLEL_NOTE, "openai/gpt-4o"),
    false
  ) as Json;
  const msgs: Json[] = out.messages;
  const at = msgs.findIndex((m) => Array.isArray(m.tool_calls) && m.tool_calls.length === 2);
  assert.ok(at >= 0, "assistant tool_calls turn present");
  assert.deepEqual(
    msgs.slice(at + 1).map((m) => [m.role, m.tool_call_id ?? m.content]),
    [
      ["tool", "call_a"],
      ["tool", "call_b"],
      ["user", "note"],
    ]
  );
});

// Guard: the Claude translator already merges consecutive user/tool turns and puts
// tool_result blocks first, so this holds before the ingress fix too.
test("R2-P2-2: Claude egress puts both tool_result blocks first in the next user turn", () => {
  const out = translateRequest(
    FORMATS.OPENAI,
    FORMATS.CLAUDE,
    "claude-sonnet-4-5",
    ingress(PARALLEL_NOTE, "claude/claude-sonnet-4-5"),
    false
  ) as Json;
  const msgs: Json[] = out.messages;
  const at = msgs.findIndex(
    (m) =>
      m.role === "assistant" &&
      Array.isArray(m.content) &&
      m.content.filter((b: Json) => b.type === "tool_use").length === 2
  );
  assert.ok(at >= 0, "assistant tool_use turn present");
  const toolUseIds = msgs[at].content
    .filter((b: Json) => b.type === "tool_use")
    .map((b: Json) => b.id);
  const next = msgs[at + 1];
  assert.equal(next.role, "user");
  const blocks: Json[] = next.content;
  assert.deepEqual(
    blocks.slice(0, 2).map((b) => [b.type, b.tool_use_id]),
    toolUseIds.map((id: string) => ["tool_result", id]),
    "both tool_result blocks lead the user turn"
  );
  const rest = msgs.slice(at + 1).flatMap((m) => (Array.isArray(m.content) ? m.content : []));
  const resultIdx = rest.map((b, i) => (b.type === "tool_result" ? i : -1)).filter((i) => i >= 0);
  const noteIdx = rest.findIndex((b) => b.type === "text" && b.text === "note");
  assert.deepEqual(resultIdx, [0, 1], "no non-tool block splits the tool results");
  assert.ok(noteIdx > 1, "note preserved after the tool results");
});

// Guard: openai-to-gemini already gathers the round's tool responses by id after
// the functionCall turn, so this holds before the ingress fix too. The merged
// tool-result + note turn keeps its functionResponses contiguous and last (9router#4802).
test("R2-P2-2: Gemini egress keeps both functionResponses together after the note", (t) => {
  // Client-echoed signatures are honored in bypass mode (enabled mode trusts the cache).
  setGeminiThoughtSignatureMode("bypass");
  t.after(() => clearGeminiThoughtSignatures());
  const out = translateRequest(
    FORMATS.OPENAI,
    FORMATS.GEMINI,
    "gemini-2.5-pro",
    ingress(PARALLEL_NOTE),
    false
  ) as Json;
  const contents: Json[] = out.contents;
  const at = contents.findIndex((c) => c.parts.some((p: Json) => p.functionCall));
  assert.ok(at >= 0, "functionCall turn present");
  assert.deepEqual(
    contents[at].parts.filter((p: Json) => p.functionCall).map((p: Json) => p.functionCall.name),
    ["fa", "fb"]
  );
  const later = contents.slice(at + 1).flatMap((c) => c.parts);
  const idx = (pred: (p: Json) => boolean) => later.findIndex(pred);
  const a = idx((p) => p.functionResponse?.name === "fa");
  const b = idx((p) => p.functionResponse?.name === "fb");
  const note = idx((p) => p.text === "note");
  assert.ok(a >= 0 && b >= 0 && note >= 0, "all parts present");
  assert.deepEqual([note, a, b], [0, 1, 2], `note then both functionResponses (a=${a} b=${b})`);
  assert.equal(contents[at + 1].role, "user", "tool results answer the functionCall turn");
  assert.ok(contents[at + 1].parts.at(-1)?.functionResponse, "merged turn ends with a response");
});

test("R2-P2-2: mixed text+media across tool-response turns is deferred in order", () => {
  const out = ingress({
    contents: [
      { role: "model", parts: [fc("call_a", "fa"), fc("call_b", "fb")] },
      {
        role: "user",
        parts: [
          fr("call_a", "fa"),
          { text: "n1" },
          { inlineData: { mimeType: "image/png", data: "AAA" } },
        ],
      },
      { role: "user", parts: [fr("call_b", "fb"), { text: "n2" }] },
      { role: "model", parts: [{ text: "done" }] },
    ],
  });
  assert.deepEqual(shape(out.messages), [
    "assistant(call_a,call_b)",
    "tool(call_a)",
    "tool(call_b)",
    "user:n1+image_url",
    "user:n2",
    "assistant:done",
  ]);
});

test("R2-P2-2 edge: co-located fr(A)+fc(B) starts a new round, not deferred", () => {
  const out = ingress({
    contents: [
      { role: "model", parts: [fc("call_a", "fa")] },
      { role: "model", parts: [fr("call_a", "fa"), fc("call_b", "fb")] },
      { role: "user", parts: [fr("call_b", "fb")] },
    ],
  });
  assert.deepEqual(shape(out.messages), [
    "assistant(call_a)",
    "tool(call_a)",
    "assistant(call_b)",
    "tool(call_b)",
  ]);
});

test("R2-P2-2 edge: deferred note flushes before the next round's assistant(C)", () => {
  const out = ingress({
    contents: [
      { role: "model", parts: [fc("call_a", "fa"), fc("call_b", "fb")] },
      { role: "user", parts: [fr("call_a", "fa"), { text: "note" }] },
      { role: "model", parts: [fr("call_b", "fb"), fc("call_c", "fc")] },
      { role: "user", parts: [fr("call_c", "fc")] },
    ],
  });
  assert.deepEqual(shape(out.messages), [
    "assistant(call_a,call_b)",
    "tool(call_a)",
    "tool(call_b)",
    "user:note",
    "assistant(call_c)",
    "tool(call_c)",
  ]);
});

test("R2-P2-2 control: single call with mixed content is unchanged", () => {
  const out = ingress({
    contents: [
      { role: "model", parts: [fc("call_a", "fa")] },
      { role: "user", parts: [fr("call_a", "fa"), { text: "note" }] },
    ],
  });
  assert.deepEqual(shape(out.messages), ["assistant(call_a)", "tool(call_a)", "user:note"]);
});
