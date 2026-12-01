// Regression for upstream 9router #4992: in openai→openai passthrough, a
// delta.tool_calls fragment that OPENS a new index without an `id` was forwarded
// verbatim. Strict OpenAI-compatible clients (@ai-sdk/openai-compatible) throw
// "Expected 'id' to be a string." on such a slot opener and abort the turn.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-stream-tc-id-4992-"));
process.env.DATA_DIR = TEST_DATA_DIR;
const core = await import("../../src/lib/db/core.ts");

const { createSSEStream } = await import("../../open-sse/utils/stream.ts");
const { FORMATS } = await import("../../open-sse/translator/formats.ts");

const textEncoder = new TextEncoder();

async function readTransformed(chunks: string[], options: Record<string, unknown>) {
  const source = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(textEncoder.encode(chunk));
      controller.close();
    },
  });
  return new Response(source.pipeThrough(createSSEStream(options))).text();
}

function chunk(delta: Record<string, unknown>, finishReason: string | null = null) {
  return `data: ${JSON.stringify({
    id: "chatcmpl_4992",
    object: "chat.completion.chunk",
    created: 1,
    model: "deepseek-v4.1-flash",
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  })}\n\n`;
}

function toolCallFrames(text: string) {
  return text
    .split("\n")
    .filter((line) => line.startsWith("data: ") && !line.includes("[DONE]"))
    .map((line) => JSON.parse(line.slice(6)))
    .flatMap((payload) => payload?.choices?.[0]?.delta?.tool_calls ?? []);
}

test.after(() => {
  core.resetDbInstance();
  if (fs.existsSync(TEST_DATA_DIR)) {
    fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("#4992 passthrough fills a stable id on a tool_call fragment that opens a new index without one", async () => {
  type ToolCall = { id: string; function: { arguments: string } };
  let onCompletePayload: {
    responseBody?: { choices?: Array<{ message?: { tool_calls?: ToolCall[] } }> };
  } | null = null;
  const text = await readTransformed(
    [
      chunk({
        role: "assistant",
        tool_calls: [
          { index: 0, id: "call_a", type: "function", function: { name: "f", arguments: "" } },
        ],
      }),
      // continuation of index 0 — no id, must stay untouched
      chunk({ tool_calls: [{ index: 0, function: { arguments: '{"x":1}' } }] }),
      // opens index 1 WITHOUT an id — the defect
      chunk({
        tool_calls: [{ index: 1, type: "function", function: { name: "g", arguments: "" } }],
      }),
      // continuation of index 1 — no id
      chunk({ tool_calls: [{ index: 1, function: { arguments: "{}" } }] }),
      chunk({}, "tool_calls"),
    ],
    {
      mode: "passthrough",
      sourceFormat: FORMATS.OPENAI,
      provider: "opencode-go",
      model: "deepseek-v4.1-flash",
      body: { messages: [{ role: "user", content: "hi" }] },
      onComplete(payload: typeof onCompletePayload) {
        onCompletePayload = payload;
      },
    }
  );

  const frames = toolCallFrames(text);
  assert.equal(frames.length, 4, "all four tool_call fragments are forwarded");

  const [openA, contA, openB, contB] = frames;
  assert.equal(openA.id, "call_a", "an upstream id is preserved");
  assert.equal(contA.id, undefined, "a continuation fragment is not given an id");

  assert.equal(openB.index, 1);
  assert.equal(typeof openB.id, "string", "the slot opener for index 1 carries a string id");
  assert.ok(openB.id.length > 0, "the generated id is non-empty");
  assert.notEqual(openB.id, "call_a", "the generated id does not collide with index 0");
  assert.equal(contB.id, undefined, "the continuation of index 1 is not given another id");

  const finalToolCalls = onCompletePayload?.responseBody?.choices?.[0]?.message?.tool_calls;
  assert.ok(Array.isArray(finalToolCalls), "the call-log response carries tool_calls");
  assert.equal(finalToolCalls.length, 2);
  assert.equal(finalToolCalls[0].id, "call_a");
  assert.equal(
    finalToolCalls[1].id,
    openB.id,
    "the call log records the same id sent to the client"
  );
  assert.equal(finalToolCalls[1].function.arguments, "{}");
});

test("#4992 passthrough treats an empty-string id on a slot opener as missing", async () => {
  const text = await readTransformed(
    [
      chunk({
        role: "assistant",
        tool_calls: [
          { index: 0, id: "", type: "function", function: { name: "f", arguments: "" } },
        ],
      }),
      chunk({}, "tool_calls"),
    ],
    {
      mode: "passthrough",
      sourceFormat: FORMATS.OPENAI,
      provider: "opencode-go",
      model: "deepseek-v4.1-flash",
      body: { messages: [{ role: "user", content: "hi" }] },
    }
  );

  const [opener] = toolCallFrames(text);
  assert.equal(typeof opener.id, "string");
  assert.ok(opener.id.length > 0, "an empty id is replaced on the slot opener");
});

// Codex R12 [P2-2]: once an opener id was synthesized, a late upstream id on the same slot is
// dropped from the forwarded frame, or concatenating clients assemble `<synthesized><late>`.
type LoggedToolCall = { id: string; function: { name: string; arguments: string } };
type CompletePayload = {
  responseBody?: { choices?: Array<{ message?: { tool_calls?: LoggedToolCall[] } }> };
};

async function runPassthrough(chunks: string[]) {
  let completed: CompletePayload | null = null;
  const text = await readTransformed([...chunks, chunk({}, "tool_calls")], {
    mode: "passthrough",
    sourceFormat: FORMATS.OPENAI,
    provider: "opencode-go",
    model: "deepseek-v4.1-flash",
    body: { messages: [{ role: "user", content: "hi" }] },
    onComplete(payload: CompletePayload) {
      completed = payload;
    },
  });
  const logged = (completed as CompletePayload | null)?.responseBody?.choices?.[0]?.message
    ?.tool_calls;
  assert.ok(Array.isArray(logged), "the call-log response carries tool_calls");
  return { frames: toolCallFrames(text), logged };
}

test("R12 P2-2: a late upstream id after a synthesized opener id is not forwarded", async () => {
  const { frames, logged } = await runPassthrough([
    chunk({
      role: "assistant",
      tool_calls: [{ index: 0, type: "function", function: { name: "f", arguments: "" } }],
    }),
    chunk({
      tool_calls: [{ index: 0, id: "upstream_late_id_99", function: { arguments: '{"q":1}' } }],
    }),
  ]);
  assert.equal(frames.length, 2);
  const [opener, cont] = frames;
  assert.match(opener.id, /^call_[0-9a-f]{24}$/);
  assert.ok(!("id" in cont), `continuation still carries id ${cont.id}`);
  assert.equal(cont.function.arguments, '{"q":1}');
  assert.equal(logged.length, 1);
  assert.equal(logged[0].id, opener.id);
  assert.equal(logged[0].function.arguments, '{"q":1}');
});

test("R12 P2-2: late ids after an empty-string opener id are all dropped", async () => {
  const { frames, logged } = await runPassthrough([
    chunk({
      role: "assistant",
      tool_calls: [{ index: 0, id: "", type: "function", function: { name: "f", arguments: "" } }],
    }),
    chunk({ tool_calls: [{ index: 0, id: "late_id_after_empty", function: { arguments: "{" } }] }),
    chunk({ tool_calls: [{ index: 0, id: "", function: { arguments: "}" } }] }),
  ]);
  assert.equal(frames.length, 3);
  const [opener, ...conts] = frames;
  assert.match(opener.id, /^call_[0-9a-f]{24}$/);
  for (const cont of conts) assert.ok(!("id" in cont), `continuation carries id ${cont.id}`);
  assert.equal(logged[0].id, opener.id);
  assert.equal(logged[0].function.arguments, "{}");
});

test("R12 P2-2: mixed slots keep upstream ids; only the synthesized slot drops its late id", async () => {
  const { frames, logged } = await runPassthrough([
    chunk({
      role: "assistant",
      tool_calls: [
        { index: 0, id: "call_real_0", type: "function", function: { name: "a", arguments: "" } },
      ],
    }),
    chunk({ tool_calls: [{ index: 0, function: { arguments: '{"a":0}' } }] }),
    chunk({ tool_calls: [{ index: 1, type: "function", function: { name: "b", arguments: "" } }] }),
    chunk({
      tool_calls: [{ index: 1, id: "upstream_late_1", function: { arguments: '{"b":1}' } }],
    }),
    chunk({
      tool_calls: [
        { index: 2, id: "call_real_2", type: "function", function: { name: "c", arguments: "" } },
      ],
    }),
    chunk({ tool_calls: [{ index: 2, function: { arguments: '{"c":2}' } }] }),
  ]);
  assert.equal(frames.length, 6);
  const [open0, cont0, open1, cont1, open2, cont2] = frames;
  assert.equal(open0.id, "call_real_0");
  assert.ok(!("id" in cont0));
  assert.match(open1.id, /^call_[0-9a-f]{24}$/);
  assert.ok(!("id" in cont1), `index 1 continuation carries id ${cont1.id}`);
  assert.equal(cont1.function.arguments, '{"b":1}');
  assert.equal(open2.id, "call_real_2");
  assert.ok(!("id" in cont2));
  assert.deepEqual(
    logged.map((call) => [call.id, call.function.name, call.function.arguments]),
    [
      ["call_real_0", "a", '{"a":0}'],
      [open1.id, "b", '{"b":1}'],
      ["call_real_2", "c", '{"c":2}'],
    ]
  );
});

// Codex R13 [P2-1]/[P2-2]: every passthrough emission site — the mixed reasoning split, the
// multi-line SSE EOF tail and the single-line EOF tail — runs the same #4992 normalization.
type Delta = Record<string, unknown> & { tool_calls?: Array<Record<string, unknown>> };
type Frame = { choices?: Array<{ delta?: Delta; finish_reason?: string | null }> };
const SYNTH_ID = /^call_[0-9a-f]{24}$/;

async function runRaw(parts: string[]) {
  let completed: CompletePayload | null = null;
  const text = await readTransformed(parts, {
    mode: "passthrough",
    sourceFormat: FORMATS.OPENAI,
    provider: "opencode-go",
    model: "deepseek-v4.1-flash",
    body: { messages: [{ role: "user", content: "hi" }] },
    onComplete(payload: CompletePayload) {
      completed = payload;
    },
  });
  const frames: Frame[] = text
    .split("\n")
    .filter((line) => line.startsWith("data: ") && !line.includes("[DONE]"))
    .map((line) => JSON.parse(line.slice(6)));
  const deltas = frames.map((frame) => frame.choices?.[0]?.delta ?? {});
  const logged = (completed as CompletePayload | null)?.responseBody?.choices?.[0]?.message
    ?.tool_calls;
  assert.ok(Array.isArray(logged), "the call-log response carries tool_calls");
  return {
    deltas,
    toolCalls: deltas.flatMap((delta) => delta.tool_calls ?? []),
    finishCount: frames.filter((frame) => frame.choices?.[0]?.finish_reason).length,
    logged,
  };
}

const reasoningOf = (delta: Delta) => delta.reasoning_content ?? delta.reasoning;
const argsOf = (tc: Record<string, unknown>) => (tc.function as { arguments: string }).arguments;
const finishChunk = () => `${chunk({}, "tool_calls")}data: [DONE]\n\n`;
/** A final `data:` frame with no trailing newline at EOF (single-line flush path). */
const singleLineTail = (delta: Record<string, unknown>) => chunk(delta, "tool_calls").trimEnd();
/** A final frame split across two `data:` lines with no event delimiter at EOF. */
function multiLineTail(delta: Record<string, unknown>) {
  const json = chunk(delta, "tool_calls").trimEnd().slice("data: ".length);
  // Split between JSON tokens: data lines are rejoined with "\n", which is only
  // valid JSON whitespace outside string literals.
  const splitAt = json.indexOf('"choices"');
  return `data: ${json.slice(0, splitAt)}\ndata: ${json.slice(splitAt)}`;
}
const opener = (extra: Record<string, unknown> = {}) =>
  chunk({
    role: "assistant",
    tool_calls: [{ index: 0, type: "function", function: { name: "f", arguments: "" }, ...extra }],
  });

for (const [label, idField] of [
  ["omitted", {}],
  ["empty-string", { id: "" }],
  ["null", { id: null }],
] as const) {
  test(`R13 P2-1: mixed reasoning+content+tool_calls opener (id ${label}) gets one synthesized id`, async () => {
    const { deltas, toolCalls, logged } = await runRaw([
      chunk({
        role: "assistant",
        reasoning_content: "thinking",
        content: "hello",
        tool_calls: [
          { index: 0, type: "function", function: { name: "f", arguments: '{"x":1}' }, ...idField },
        ],
      }),
      finishChunk(),
    ]);
    const reasoningFrame = deltas.find((delta) => reasoningOf(delta) === "thinking");
    assert.ok(reasoningFrame, "the reasoning half is split into its own frame");
    assert.ok(!("tool_calls" in reasoningFrame), "the reasoning frame carries no tool_calls");
    assert.ok(!("content" in reasoningFrame), "the reasoning frame carries no content");
    const contentFrame = deltas.find((delta) => delta.content === "hello");
    assert.ok(contentFrame?.tool_calls, "the content frame carries the tool_calls");
    assert.equal(toolCalls.length, 1, "tool_calls are emitted exactly once (no duplicated args)");
    const [tc] = toolCalls;
    assert.match(String(tc.id), SYNTH_ID);
    assert.equal(argsOf(tc), '{"x":1}');
    assert.equal(logged.length, 1);
    assert.equal(logged[0].id, tc.id);
    assert.equal(logged[0].function.arguments, '{"x":1}');
  });
}

test("R13 P2-1: a late id on a mixed reasoning+content continuation of a synthesized slot is dropped", async () => {
  const { deltas, toolCalls, logged } = await runRaw([
    opener(),
    chunk({
      reasoning_content: "more thought",
      content: "text",
      tool_calls: [{ index: 0, id: "late", function: { arguments: '{"q":1}' } }],
    }),
    finishChunk(),
  ]);
  const reasoningFrame = deltas.find((delta) => reasoningOf(delta) === "more thought");
  assert.ok(
    reasoningFrame && !("tool_calls" in reasoningFrame),
    "reasoning frame has no tool_calls"
  );
  const cont = deltas.find((delta) => delta.content === "text")?.tool_calls?.[0];
  assert.ok(cont, "the content frame carries the continuation");
  assert.ok(!("id" in cont), `continuation still carries id ${String(cont.id)}`);
  assert.equal(argsOf(cont), '{"q":1}');
  assert.equal(toolCalls.length, 2, "opener + one continuation, no duplicates");
  assert.match(String(toolCalls[0].id), SYNTH_ID);
  assert.ok(!toolCalls.some((tc) => tc.id === "late"));
  assert.deepEqual([logged[0].id, logged[0].function.arguments], [toolCalls[0].id, '{"q":1}']);
});

test("R13 P2-1 control: an upstream opener id in a mixed reasoning+content chunk is kept once", async () => {
  const { deltas, toolCalls, logged } = await runRaw([
    chunk({
      role: "assistant",
      reasoning_content: "plan",
      content: "go",
      tool_calls: [
        {
          index: 0,
          id: "call_up_mixed",
          type: "function",
          function: { name: "f", arguments: "{}" },
        },
      ],
    }),
    finishChunk(),
  ]);
  const reasoningFrame = deltas.find((delta) => reasoningOf(delta) === "plan");
  assert.ok(reasoningFrame && !("tool_calls" in reasoningFrame));
  assert.equal(toolCalls.length, 1);
  const contentFrame = deltas.find((delta) => delta.content === "go");
  assert.equal(contentFrame?.tool_calls?.[0]?.id, "call_up_mixed");
  assert.deepEqual([logged[0].id, logged[0].function.arguments], ["call_up_mixed", "{}"]);
});

for (const [label, tail] of [
  ["single-line", singleLineTail],
  ["multi-line", multiLineTail],
] as const) {
  test(`R13 P2-2: a missing-id opener in a ${label} EOF tail gets a synthesized, logged id`, async () => {
    const { toolCalls, logged, finishCount } = await runRaw([
      chunk({ role: "assistant", content: "" }),
      tail({
        tool_calls: [{ index: 0, type: "function", function: { name: "f", arguments: '{"a":1}' } }],
      }),
    ]);
    assert.equal(toolCalls.length, 1);
    assert.match(String(toolCalls[0].id), SYNTH_ID);
    assert.deepEqual([logged[0].id, logged[0].function.arguments], [toolCalls[0].id, '{"a":1}']);
    assert.equal(finishCount, 1, "the tail finish_reason suppresses the synthetic finish chunk");
  });
}

for (const [label, tail, lateId] of [
  ["single-line", singleLineTail, "late_tail_single"],
  ["single-line numeric", singleLineTail, 999],
  ["multi-line", multiLineTail, "late_tail_multi"],
] as const) {
  test(`R13 P2-2: a late id in a ${label} EOF tail after a synthesized opener is dropped`, async () => {
    const { toolCalls, logged, finishCount } = await runRaw([
      opener(),
      tail({ tool_calls: [{ index: 0, id: lateId, function: { arguments: '{"a":1}' } }] }),
    ]);
    assert.equal(toolCalls.length, 2);
    const [open, cont] = toolCalls;
    assert.match(String(open.id), SYNTH_ID);
    assert.ok(!("id" in cont), `tail continuation still carries id ${String(cont.id)}`);
    assert.equal(argsOf(cont), '{"a":1}');
    assert.deepEqual([logged[0].id, logged[0].function.arguments], [open.id, '{"a":1}']);
    assert.equal(finishCount, 1, "no duplicate synthetic finish chunk");
  });
}

test("R13 P2-2 control: an upstream opener id survives and single-line tail args are logged", async () => {
  const { toolCalls, logged } = await runRaw([
    opener({ id: "call_up_tail" }),
    singleLineTail({ tool_calls: [{ index: 0, function: { arguments: '{"a":1}' } }] }),
  ]);
  assert.equal(toolCalls[0].id, "call_up_tail");
  assert.ok(!("id" in toolCalls[1]));
  assert.deepEqual([logged[0].id, logged[0].function.arguments], ["call_up_tail", '{"a":1}']);
});

test("R13 P2-2 control: multi-line tail keeps real ids and drops only the synthesized slot's late id", async () => {
  const { toolCalls, logged, finishCount } = await runRaw([
    opener({ id: "call_real_0", function: { name: "a", arguments: "" } }),
    chunk({ tool_calls: [{ index: 1, type: "function", function: { name: "b", arguments: "" } }] }),
    multiLineTail({
      tool_calls: [
        { index: 0, id: "call_real_0", function: { arguments: '{"a":0}' } },
        { index: 1, id: "late_multi_1", function: { arguments: '{"b":1}' } },
      ],
    }),
  ]);
  assert.equal(toolCalls.length, 4);
  const [open0, open1, tail0, tail1] = toolCalls;
  assert.equal(open0.id, "call_real_0");
  assert.match(String(open1.id), SYNTH_ID);
  assert.equal(tail0.id, "call_real_0", "a real upstream id is never stripped");
  assert.ok(!("id" in tail1), `synthesized slot still carries late id ${String(tail1.id)}`);
  assert.deepEqual(
    logged.map((call) => [call.id, call.function.name, call.function.arguments]),
    [
      ["call_real_0", "a", '{"a":0}'],
      [open1.id, "b", '{"b":1}'],
    ]
  );
  assert.equal(finishCount, 1);
});

// Codex R14 [P2-2]: tool-call slots are scoped per `choice.index` (n > 1) and every choice of a
// frame is normalized; only choice 0 feeds the call log.
type ChoiceFrame = {
  choices?: Array<{ index?: number; delta?: Delta; finish_reason?: string | null }>;
};
type ChoiceCompletePayload = {
  responseBody?: {
    choices?: Array<{ finish_reason?: string; message?: { tool_calls?: LoggedToolCall[] } }>;
  };
};

const choice = (index: number, delta: Record<string, unknown>, finish: string | null = null) => ({
  index,
  delta,
  finish_reason: finish,
});
const frameOf = (choices: Array<ReturnType<typeof choice>>) =>
  `data: ${JSON.stringify({
    id: "chatcmpl_4992",
    object: "chat.completion.chunk",
    created: 1,
    model: "deepseek-v4.1-flash",
    choices,
  })}\n\n`;
const toolCall = (name: string, args: string, extra: Record<string, unknown> = {}) => ({
  index: 0,
  type: "function",
  function: { name, arguments: args },
  ...extra,
});
const done = "data: [DONE]\n\n";
/** EOF tail variants of one SSE frame: newline-free single line, or split over two data lines. */
const asSingleLine = (frame: string) => frame.trimEnd();
function asMultiLine(frame: string) {
  const json = frame.trimEnd().slice("data: ".length);
  const splitAt = json.indexOf('"choices"');
  return `data: ${json.slice(0, splitAt)}\ndata: ${json.slice(splitAt)}`;
}

async function runChoices(parts: string[]) {
  let completed: ChoiceCompletePayload | null = null;
  const text = await readTransformed(parts, {
    mode: "passthrough",
    sourceFormat: FORMATS.OPENAI,
    provider: "opencode-go",
    model: "deepseek-v4.1-flash",
    body: { messages: [{ role: "user", content: "hi" }] },
    onComplete(payload: ChoiceCompletePayload) {
      completed = payload;
    },
  });
  const frames: ChoiceFrame[] = text
    .split("\n")
    .filter((line) => line.startsWith("data: ") && !line.includes("[DONE]"))
    .map((line) => JSON.parse(line.slice(6)));
  const all = frames.flatMap((frame) => frame.choices ?? []);
  const of = (index: number) => all.filter((entry) => (entry.index ?? 0) === index);
  const body = (completed as ChoiceCompletePayload | null)?.responseBody?.choices?.[0];
  return {
    frames,
    toolCallsOf: (index: number) => of(index).flatMap((entry) => entry.delta?.tool_calls ?? []),
    finishesOf: (index: number) => of(index).flatMap((entry) => entry.finish_reason ?? []),
    finishCount: all.filter((entry) => entry.finish_reason).length,
    logged: body?.message?.tool_calls ?? [],
    loggedFinish: body?.finish_reason,
    hasDone: text.includes("data: [DONE]"),
  };
}

test("R14 P2-2: a synthesized choice-0 opener never strips choice 1's valid opener id", async () => {
  const run = await runChoices([
    frameOf([choice(0, { role: "assistant", tool_calls: [toolCall("tool_c0", '{"c":0}')] })]),
    frameOf([
      choice(1, {
        role: "assistant",
        tool_calls: [toolCall("tool_c1", '{"c":1', { id: "call_valid_choice1" })],
      }),
    ]),
    frameOf([choice(1, { tool_calls: [{ index: 0, function: { arguments: "}" } }] })]),
    frameOf([choice(0, {}, "tool_calls")]),
    frameOf([choice(1, {}, "tool_calls")]) + done,
  ]);
  const [open0] = run.toolCallsOf(0);
  const [open1, cont1] = run.toolCallsOf(1);
  assert.match(String(open0.id), SYNTH_ID);
  assert.equal(open1.id, "call_valid_choice1", "choice 1's upstream opener id is kept verbatim");
  assert.ok(!("id" in cont1));
  assert.deepEqual(
    run.logged.map((call) => [call.id, call.function.name, call.function.arguments]),
    [[open0.id, "tool_c0", '{"c":0}']],
    "the call log holds choice 0's tool call only, with no bleed from choice 1"
  );
  assert.equal(run.loggedFinish, "tool_calls");
});

test("R14 P2-2: choice 1's synthesized opener drops its own late id without touching choice 0", async () => {
  const run = await runChoices([
    frameOf([choice(0, { role: "assistant", tool_calls: [toolCall("a", "", { id: "call_c0" })] })]),
    frameOf([choice(1, { role: "assistant", tool_calls: [toolCall("b", "")] })]),
    frameOf([
      choice(1, { tool_calls: [{ index: 0, id: "late_c1", function: { arguments: "{}" } }] }),
    ]),
    frameOf([
      choice(0, { tool_calls: [{ index: 0, id: "call_c0", function: { arguments: "[]" } }] }),
    ]),
    frameOf([choice(0, {}, "tool_calls"), choice(1, {}, "tool_calls")]) + done,
  ]);
  const [open0, cont0] = run.toolCallsOf(0);
  const [open1, cont1] = run.toolCallsOf(1);
  assert.equal(open0.id, "call_c0");
  assert.equal(cont0.id, "call_c0", "choice 0's real continuation id is never stripped");
  assert.match(String(open1.id), SYNTH_ID);
  assert.ok(!("id" in cont1), `choice 1 continuation still carries ${String(cont1.id)}`);
  assert.deepEqual(
    run.logged.map((call) => [call.id, call.function.name, call.function.arguments]),
    [["call_c0", "a", "[]"]]
  );
});

test("R14 P2-2: a same-frame n>1 chunk synthesizes a distinct opener id for every choice", async () => {
  const run = await runChoices([
    frameOf([
      choice(0, { role: "assistant", tool_calls: [toolCall("a", "")] }),
      choice(1, { role: "assistant", tool_calls: [toolCall("b", "")] }),
    ]),
    frameOf([choice(0, {}, "tool_calls"), choice(1, {}, "tool_calls")]) + done,
  ]);
  const [open0] = run.toolCallsOf(0);
  const [open1] = run.toolCallsOf(1);
  assert.match(String(open0.id), SYNTH_ID);
  assert.match(String(open1.id), SYNTH_ID);
  assert.notEqual(open0.id, open1.id);
  assert.deepEqual(
    run.logged.map((call) => [call.id, call.function.name]),
    [[open0.id, "a"]]
  );
});

test("R14 P2-2: the mixed reasoning split frame carries choice 0 only; choices[1+] are emitted once", async () => {
  const run = await runChoices([
    frameOf([
      choice(0, {
        role: "assistant",
        reasoning_content: "think",
        content: "hi",
        tool_calls: [toolCall("a", "{}")],
      }),
      choice(1, { role: "assistant", tool_calls: [toolCall("b", "{}")] }),
    ]),
    frameOf([choice(0, {}, "tool_calls"), choice(1, {}, "tool_calls")]) + done,
  ]);
  const [reasoningFrame, contentFrame] = run.frames;
  assert.equal(reasoningFrame.choices?.length, 1, "no duplicated choices[1] on the split frame");
  const reasoningDelta = reasoningFrame.choices?.[0]?.delta ?? {};
  assert.equal(reasoningOf(reasoningDelta), "think");
  assert.ok(!("tool_calls" in reasoningDelta));
  assert.deepEqual(
    contentFrame.choices?.map((entry) => entry.index),
    [0, 1]
  );
  const [open0] = run.toolCallsOf(0);
  const choice1Calls = run.toolCallsOf(1);
  assert.equal(choice1Calls.length, 1, "choice 1's tool call is emitted exactly once");
  assert.match(String(open0.id), SYNTH_ID);
  assert.match(String(choice1Calls[0].id), SYNTH_ID);
  assert.notEqual(open0.id, choice1Calls[0].id);
});

// Codex R14 [P2-3]: transform() and both EOF tail paths share one per-choice finish normalizer.
const toolOpener = frameOf([
  choice(0, { role: "assistant", tool_calls: [toolCall("f", "{}", { id: "call_1" })] }),
]);
const stopFrame = (delta: Record<string, unknown> = {}) => frameOf([choice(0, delta, "stop")]);

for (const [label, tail] of [
  ["single-line", asSingleLine],
  ["multi-line", asMultiLine],
] as const) {
  test(`R14 P2-3: a ${label} EOF tail "stop" after tool calls becomes "tool_calls"`, async () => {
    const run = await runChoices([toolOpener, tail(stopFrame())]);
    assert.deepEqual(run.finishesOf(0), ["tool_calls"]);
    assert.equal(run.finishCount, 1, "the tail finish suppresses the synthetic finish chunk");
  });

  test(`R14 P2-3: a ${label} EOF tail with a tool call and "stop" in one frame becomes "tool_calls"`, async () => {
    const run = await runChoices([
      frameOf([choice(0, { role: "assistant", content: "" })]),
      tail(stopFrame({ tool_calls: [toolCall("f", "{}")] })),
    ]);
    assert.match(String(run.toolCallsOf(0)[0].id), SYNTH_ID);
    assert.deepEqual(run.finishesOf(0), ["tool_calls"]);
    assert.equal(run.finishCount, 1);
  });

  test(`R14 P2-3 control: a ${label} EOF tail "stop" without tool calls stays "stop"`, async () => {
    const run = await runChoices([
      frameOf([choice(0, { role: "assistant", content: "hello" })]),
      tail(stopFrame()),
    ]);
    assert.deepEqual(run.finishesOf(0), ["stop"]);
    assert.equal(run.finishCount, 1);
  });
}

for (const [label, finalize] of [
  ["transform()", (frame: string) => frame + done],
  ["single-line EOF tail", asSingleLine],
  ["multi-line EOF tail", asMultiLine],
] as const) {
  test(`R14 P2-3: per-choice finish rewrite in ${label} leaves a text-only choice at "stop"`, async () => {
    const run = await runChoices([
      frameOf([
        choice(0, { role: "assistant", tool_calls: [toolCall("f", "{}", { id: "call_n0" })] }),
        choice(1, { role: "assistant", content: "plain text" }),
      ]),
      finalize(frameOf([choice(0, {}, "stop"), choice(1, {}, "stop")])),
    ]);
    assert.deepEqual(run.finishesOf(0), ["tool_calls"]);
    assert.deepEqual(run.finishesOf(1), ["stop"]);
    assert.equal(run.finishCount, 2, "no synthetic finish chunk on top of the upstream ones");
  });
}

// Codex R15 [P2-2]: flush() tracks finished choices per choice, so one choice's finish_reason
// never hides another choice that the upstream left unfinished at EOF.
for (const [label, choice0Delta, expected] of [
  [
    "tool calls",
    { role: "assistant", tool_calls: [toolCall("f", "{}", { id: "call_u0" })] },
    "tool_calls",
  ],
  ["text", { role: "assistant", content: "unfinished c0" }, "stop"],
] as const) {
  test(`R15 P2-2: choice 0 (${label}) left unfinished while choice 1 finishes gets its own synthetic finish`, async () => {
    const run = await runChoices([
      frameOf([choice(0, choice0Delta), choice(1, { role: "assistant", content: "c1" }, "stop")]),
    ]);
    assert.deepEqual(run.finishesOf(0), [expected], "choice 0 is finished on the wire");
    assert.deepEqual(run.finishesOf(1), ["stop"], "choice 1's finish is not duplicated");
    assert.equal(run.finishCount, 2);
    assert.equal(run.loggedFinish, expected);
    assert.ok(run.hasDone);
  });
}

test("R15 P2-2: choice 1 (tool calls) left unfinished while choice 0 finishes gets its own synthetic finish", async () => {
  const run = await runChoices([
    frameOf([
      choice(0, { role: "assistant", content: "c0" }, "stop"),
      choice(1, { role: "assistant", tool_calls: [toolCall("g", "{}", { id: "call_u1" })] }),
    ]),
  ]);
  assert.deepEqual(run.finishesOf(0), ["stop"], "choice 0's finish is not duplicated");
  assert.deepEqual(run.finishesOf(1), ["tool_calls"]);
  assert.equal(run.finishCount, 2);
  assert.ok(run.hasDone);
});

test("R15 P2-2 control: both choices finishing explicitly get no synthetic finish", async () => {
  const run = await runChoices([
    frameOf([
      choice(0, { role: "assistant", tool_calls: [toolCall("f", "{}", { id: "call_b0" })] }),
      choice(1, { role: "assistant", content: "c1" }),
    ]),
    frameOf([choice(0, {}, "tool_calls"), choice(1, {}, "stop")]),
  ]);
  assert.deepEqual(run.finishesOf(0), ["tool_calls"]);
  assert.deepEqual(run.finishesOf(1), ["stop"]);
  assert.equal(run.finishCount, 2);
});

test("R15 P2-2 control: a single unfinished or empty choice still gets one synthetic finish (#7800)", async () => {
  const unfinished = await runChoices([frameOf([choice(0, { role: "assistant", content: "hi" })])]);
  assert.deepEqual(unfinished.finishesOf(0), ["stop"]);
  assert.equal(unfinished.finishCount, 1);
  const empty = await runChoices([]);
  assert.deepEqual(empty.finishesOf(0), ["stop"]);
  assert.equal(empty.finishCount, 1);
  assert.ok(empty.hasDone);
});

// Codex R15 [P2-3]: an omitted `choice.index` keeps its position through sanitizeStreamingChunk
// (transform) and both EOF tails, so two choices never collapse onto one `c0:` slot.
const positional = (frame: ChoiceFrame | undefined) =>
  (frame?.choices ?? []).map((entry, i) => ({ ...entry, index: entry.index ?? i }));

for (const [pathLabel, finalize] of [
  ["transform()", (frame: string) => frame],
  ["single-line EOF tail", asSingleLine],
  ["multi-line EOF tail", asMultiLine],
] as const) {
  for (const finish of ["stop", null] as const) {
    test(`R15 P2-3: omitted choice indexes stay [0, 1] in ${pathLabel} (finish ${finish})`, async () => {
      const unindexed = `data: ${JSON.stringify({
        id: "chatcmpl_r15",
        object: "chat.completion.chunk",
        created: 1,
        model: "deepseek-v4.1-flash",
        choices: [
          {
            delta: { role: "assistant", tool_calls: [toolCall("f0", '{"c":0}')] },
            finish_reason: finish,
          },
          {
            delta: {
              role: "assistant",
              tool_calls: [toolCall("f1", '{"c":1}', { id: "call_valid_second_choice" })],
            },
            finish_reason: finish,
          },
        ],
      })}\n\n`;
      const run = await runChoices([finalize(unindexed)]);
      const toolFrame = run.frames.find((frame) =>
        frame.choices?.some((entry) => entry.delta?.tool_calls)
      );
      const choices = positional(toolFrame);
      assert.deepEqual(
        choices.map((entry) => entry.index),
        [0, 1]
      );
      if (pathLabel === "transform()") {
        assert.deepEqual(
          toolFrame?.choices?.map((entry) => entry.index),
          [0, 1],
          "sanitizeStreamingChunk keeps the positional index"
        );
      }
      const [tc0] = choices[0].delta?.tool_calls ?? [];
      const [tc1] = choices[1].delta?.tool_calls ?? [];
      assert.match(String(tc0.id), SYNTH_ID);
      assert.equal(tc1.id, "call_valid_second_choice", "choice 1's opener id is kept verbatim");
      assert.deepEqual(
        run.logged.map((call) => [call.id, call.function.name, call.function.arguments]),
        [[tc0.id, "f0", '{"c":0}']],
        "the call log holds choice 0 only, with no merge from choice 1"
      );
      const finishes = run.frames.flatMap(positional).filter((entry) => entry.finish_reason);
      assert.deepEqual(
        finishes.map((entry) => [entry.index, entry.finish_reason]),
        [
          [0, "tool_calls"],
          [1, "tool_calls"],
        ]
      );
    });
  }
}
