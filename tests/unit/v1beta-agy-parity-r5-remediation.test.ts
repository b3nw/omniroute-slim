// /v1beta (agy / @google/genai) parity — Round 5 review remediation regressions:
//   - R5-P2-1: a native `toolConfig.functionCallingConfig.allowedFunctionNames` is
//     enforced on every non-Gemini egress (OpenAI Chat, Anthropic Claude incl. the
//     Antigravity Claude shape, OpenAI Responses, Cursor, Kiro) by exposing only the
//     allowed declarations — without mutating the caller's body — and an empty
//     intersection never leaves a forced tool_choice without tools. Gemini /
//     Antigravity / gemini-cli keep every declaration plus the native allowlist;
//   - R5-P2-2: inline WAV / MP3 audio becomes an OpenAI `input_audio` block (other
//     audio, PDFs and video stay `file` blocks); Gemini-family egress round-trips the
//     caller's exact MIME and no non-Gemini egress leaks the internal MIME metadata.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-v1beta-agy-r5-"));

const { convertGeminiToInternal } =
  await import("../../src/app/api/v1beta/models/[...path]/convertGeminiToInternal.ts");
const { translateChatRequestToGeminiCli, parseContentParts } =
  await import("../../open-sse/translator/request/geminiCli.ts");
const { translateRequest } = await import("../../open-sse/translator/index.ts");
const { FORMATS } = await import("../../open-sse/translator/formats.ts");
const { filterToOpenAIFormat } = await import("../../open-sse/translator/helpers/openaiHelper.ts");
const { convertOpenAIContentToParts } =
  await import("../../open-sse/translator/helpers/geminiHelper.ts");
const { openaiToClaudeRequest, openaiToClaudeRequestForAntigravity } =
  await import("../../open-sse/translator/request/openai-to-claude.ts");
const { openaiToOpenAIResponsesRequest } =
  await import("../../open-sse/translator/request/openai-responses.ts");
const { buildCursorRequest } =
  await import("../../open-sse/translator/request/openai-to-cursor.ts");
const { buildKiroPayload } = await import("../../open-sse/translator/request/openai-to-kiro.ts");

type Json = Record<string, unknown>;

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

const rec = (value: unknown): Json =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Json) : {};
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

/** Walk `value` along `keys` (string → object key, number → array index). */
function dig(value: unknown, ...keys: Array<string | number>): unknown {
  let current = value;
  for (const key of keys) {
    current = typeof key === "number" ? list(current)[key] : rec(current)[key];
  }
  return current;
}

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

function ingress(body: Json, model = "openai/gpt-4o"): Json {
  return convertGeminiToInternal(body as never, model, false) as Json;
}

function egress(target: string, model: string, body: Json): Json {
  return translateRequest(FORMATS.OPENAI, target, model, structuredClone(body), false, {
    projectId: "p",
  }) as Json;
}

function geminiCli(body: Json): Json {
  return translateChatRequestToGeminiCli({
    ...structuredClone(body),
    model: "gemini-3-pro-preview",
  }).body as Json;
}

// ---------------------------------------------------------------------------
// R5-P2-1: allowedFunctionNames on non-Gemini targets
// ---------------------------------------------------------------------------

const DECLARED = ["tool_a", "tool_b", "tool_c"];

function toolBody(functionCallingConfig?: Json): Json {
  return {
    contents: [{ role: "user", parts: [{ text: "pick one" }] }],
    tools: [
      {
        functionDeclarations: DECLARED.map((name) => ({
          name,
          description: `${name} description`,
          parameters: { type: "object", properties: { q: { type: "string" } } },
        })),
      },
    ],
    ...(functionCallingConfig ? { toolConfig: { functionCallingConfig } } : {}),
  };
}

type AllowlistCase = {
  name: string;
  mode: string;
  allowed?: string[];
  /** Declarations that must stay callable on non-Gemini targets. */
  callable: string[];
  /** Expected OpenAI Chat tool_choice (undefined → absent). */
  chatChoice: unknown;
};

const ALLOWLIST_CASES: AllowlistCase[] = [
  {
    name: "ANY [a,b]",
    mode: "ANY",
    allowed: ["tool_a", "tool_b"],
    callable: ["tool_a", "tool_b"],
    chatChoice: "required",
  },
  {
    name: "VALIDATED [a,b]",
    mode: "VALIDATED",
    allowed: ["tool_a", "tool_b"],
    callable: ["tool_a", "tool_b"],
    chatChoice: "auto",
  },
  {
    name: "AUTO [a,b]",
    mode: "AUTO",
    allowed: ["tool_a", "tool_b"],
    callable: ["tool_a", "tool_b"],
    chatChoice: "auto",
  },
  {
    name: "ANY [a]",
    mode: "ANY",
    allowed: ["tool_a"],
    callable: ["tool_a"],
    chatChoice: { type: "function", function: { name: "tool_a" } },
  },
  {
    name: "ANY [nonexistent]",
    mode: "ANY",
    allowed: ["nonexistent"],
    callable: [],
    chatChoice: undefined,
  },
  {
    name: "ANY [ghost_a, ghost_b]",
    mode: "ANY",
    allowed: ["ghost_a", "ghost_b"],
    callable: [],
    chatChoice: undefined,
  },
  {
    name: "VALIDATED [nonexistent]",
    mode: "VALIDATED",
    allowed: ["nonexistent"],
    callable: [],
    chatChoice: undefined,
  },
  {
    name: "AUTO [nonexistent]",
    mode: "AUTO",
    allowed: ["nonexistent"],
    callable: [],
    chatChoice: undefined,
  },
  { name: "NONE control", mode: "NONE", callable: DECLARED, chatChoice: "none" },
  { name: "ANY without allowlist", mode: "ANY", callable: DECLARED, chatChoice: "required" },
];

function caseBody(c: AllowlistCase): Json {
  return ingress(
    toolBody({ mode: c.mode, ...(c.allowed ? { allowedFunctionNames: c.allowed } : {}) })
  );
}

const excluded = (c: AllowlistCase) => DECLARED.filter((name) => !c.callable.includes(name));

/** Claude-shaped tool_choice for a case (prefix applied to a forced tool name). */
function claudeChoice(c: AllowlistCase, prefix: string): unknown {
  if (c.chatChoice === undefined) return undefined;
  if (c.chatChoice === "required") return { type: "any" };
  if (typeof c.chatChoice === "string") return { type: c.chatChoice };
  return { type: "tool", name: `${prefix}tool_a` };
}

/** Responses-shaped tool_choice for a case. */
function responsesChoice(c: AllowlistCase): unknown {
  if (c.chatChoice && typeof c.chatChoice === "object") return { type: "function", name: "tool_a" };
  return c.chatChoice;
}

const FORCED_CHOICES = new Set(["required", "any", "tool", "function"]);

function assertNoForcedChoiceWithoutTools(out: Json, label: string): void {
  const choice = out.tool_choice;
  const kind = typeof choice === "string" ? choice : rec(choice).type;
  assert.ok(
    !(typeof kind === "string" && FORCED_CHOICES.has(kind)),
    `${label}: forced tool_choice ${JSON.stringify(choice)} with zero tools`
  );
}

function assertExcludedAbsent(out: unknown, c: AllowlistCase, label: string): void {
  const text = JSON.stringify(out);
  for (const name of excluded(c)) {
    // Word boundary: `tool_c` must not match the `tool_choice` key.
    assert.ok(!new RegExp(`\\b${name}\\b`).test(text), `${label}: excluded ${name} leaked`);
  }
}

for (const c of ALLOWLIST_CASES) {
  test(`R5-P2-1 OpenAI Chat (${c.name}): only allowed tools, consistent tool_choice`, () => {
    const out = egress(FORMATS.OPENAI, "gpt-4o", caseBody(c));
    assertNoLeakedInternalKeys(out, "openai");
    assertExcludedAbsent(out, c, "openai");
    if (c.callable.length === 0) {
      assert.equal(out.tools, undefined, "zero tools → tools omitted");
      assert.equal(out.tool_choice, undefined, "zero tools → tool_choice omitted");
      assert.ok(!("tools" in out) && !("tool_choice" in out), "no dangling undefined keys");
    } else {
      assert.deepEqual(
        list(out.tools).map((t) => dig(t, "function", "name")),
        c.callable
      );
      assert.deepEqual(out.tool_choice, c.chatChoice);
    }
  });

  test(`R5-P2-1 Claude (${c.name}): only allowed tools (prefixed), consistent tool_choice`, () => {
    const out = egress(FORMATS.CLAUDE, "claude-sonnet-4-5", caseBody(c));
    assertNoLeakedInternalKeys(out, "claude");
    assertExcludedAbsent({ tools: out.tools, tool_choice: out.tool_choice }, c, "claude");
    if (c.callable.length === 0) {
      assert.ok(!("tools" in out), "zero tools → tools omitted");
      assert.ok(!("tool_choice" in out), "zero tools → tool_choice omitted");
    } else {
      assert.deepEqual(
        list(out.tools).map((t) => rec(t).name),
        c.callable.map((name) => `proxy_${name}`)
      );
      assert.deepEqual(out.tool_choice, claudeChoice(c, "proxy_"));
    }

    const ag = openaiToClaudeRequestForAntigravity("claude-sonnet-4-5", caseBody(c), false) as Json;
    assertNoLeakedInternalKeys(ag, "claude-antigravity");
    if (c.callable.length === 0) {
      assert.ok(!("tools" in ag) && !("tool_choice" in ag), "antigravity: zero tools");
    } else {
      assert.deepEqual(
        list(ag.tools).map((t) => rec(t).name),
        c.callable
      );
      assert.deepEqual(ag.tool_choice, claudeChoice(c, ""));
    }
  });

  test(`R5-P2-1 Responses (${c.name}): only allowed tools, consistent tool_choice`, () => {
    const out = egress(FORMATS.OPENAI_RESPONSES, "gpt-4o", caseBody(c));
    assertNoLeakedInternalKeys(out, "responses");
    assertExcludedAbsent(out, c, "responses");
    if (c.callable.length === 0) {
      assert.ok(!("tools" in out) && !("tool_choice" in out), "zero tools → both omitted");
    } else {
      assert.deepEqual(
        list(out.tools).map((t) => rec(t).name),
        c.callable
      );
      assert.deepEqual(out.tool_choice, responsesChoice(c));
    }
  });

  test(`R5-P2-1 Cursor & Kiro (${c.name}): only allowed tools`, () => {
    const cursor = egress(FORMATS.CURSOR, "gpt-4o", caseBody(c));
    assertNoLeakedInternalKeys(cursor, "cursor");
    assertExcludedAbsent(cursor, c, "cursor");
    if (c.callable.length === 0) {
      assert.ok(!("tools" in cursor) && !("tool_choice" in cursor), "cursor: zero tools");
    } else {
      assert.deepEqual(
        list(cursor.tools).map((t) => dig(t, "function", "name")),
        c.callable
      );
      assert.deepEqual(cursor.tool_choice, c.chatChoice);
    }

    const kiro = egress(FORMATS.KIRO, "claude-sonnet-4-5", caseBody(c));
    assertNoLeakedInternalKeys(kiro, "kiro");
    assertExcludedAbsent(kiro, c, "kiro");
    const kiroNames = collect(kiro, (n) => !!n.toolSpecification).map((n) =>
      dig(n, "toolSpecification", "name")
    );
    // R10-P2-2: Kiro has no tool_choice, so mode NONE declares no tools at all.
    assert.deepEqual(kiroNames, c.mode === "NONE" ? [] : c.callable);
  });
}

test("R5-P2-1 empty intersection never emits a forced tool_choice on any non-Gemini target", () => {
  for (const c of ALLOWLIST_CASES.filter((x) => x.callable.length === 0)) {
    const body = caseBody(c);
    const outs: Array<[string, Json]> = [
      ["openai", egress(FORMATS.OPENAI, "gpt-4o", body)],
      ["claude", egress(FORMATS.CLAUDE, "claude-sonnet-4-5", body)],
      ["claude-ag", openaiToClaudeRequestForAntigravity("m", structuredClone(body), false) as Json],
      ["responses", egress(FORMATS.OPENAI_RESPONSES, "gpt-4o", body)],
      ["cursor", egress(FORMATS.CURSOR, "gpt-4o", body)],
    ];
    for (const [label, out] of outs) {
      assertNoForcedChoiceWithoutTools(out, `${label}/${c.name}`);
      assert.equal(list(out.tools).length, 0, `${label}/${c.name}: zero callable tools`);
    }
  }
});

test("R5-P2-1 non-Gemini translators never mutate the caller's body or tools array", () => {
  for (const c of ALLOWLIST_CASES) {
    const body = caseBody(c);
    const tools = body.tools;
    const snapshot = structuredClone(body);
    openaiToClaudeRequest("claude-sonnet-4-5", body, false);
    openaiToClaudeRequestForAntigravity("claude-sonnet-4-5", body, false);
    openaiToOpenAIResponsesRequest("gpt-4o", body, false, null);
    buildCursorRequest("gpt-4o", body, false, null);
    buildKiroPayload("claude-sonnet-4-5", body, false, null);
    assert.deepEqual(body, snapshot, `${c.name}: body mutated`);
    assert.equal(body.tools, tools, `${c.name}: tools array replaced`);
    assert.equal(list(tools).length, DECLARED.length, `${c.name}: tools array length changed`);

    // filterToOpenAIFormat rewrites the body it is handed, but never the caller's tools array.
    const filtered = filterToOpenAIFormat(body) as Json;
    assert.deepEqual(tools, snapshot.tools, `${c.name}: filterToOpenAIFormat mutated tools`);
    assertNoLeakedInternalKeys(filtered, `filterToOpenAIFormat/${c.name}`);
    assert.deepEqual(
      list(filtered.tools).map((t) => dig(t, "function", "name")),
      c.callable
    );
  }
});

test("R5-P2-1 filterToOpenAIFormat enforces the allowlist on raw Claude / Gemini tool shapes", () => {
  const params = { type: "object", properties: {} };
  const hint = {
    _omnirouteGeminiToolConfig: {
      functionCallingConfig: { mode: "ANY", allowedFunctionNames: ["tool_a", "tool_b"] },
    },
  };
  const claudeTools = DECLARED.map((name) => ({ name, description: "d", input_schema: params }));
  const geminiTools = [
    { functionDeclarations: DECLARED.map((name) => ({ name, parameters: params })) },
  ];
  const bareTools = DECLARED.map((name) => ({ function: { name, parameters: params } }));
  for (const tools of [claudeTools, geminiTools, bareTools]) {
    const snapshot = structuredClone(tools);
    const out = filterToOpenAIFormat({
      messages: [{ role: "user", content: "x" }],
      tools,
      tool_choice: "required",
      ...hint,
    }) as Json;
    assertNoLeakedInternalKeys(out, "raw tools");
    assert.deepEqual(
      list(out.tools).map((t) => dig(t, "function", "name") ?? rec(t).name),
      ["tool_a", "tool_b"]
    );
    assert.equal(out.tool_choice, "required");
    assert.deepEqual(tools, snapshot, "raw tools array not mutated");
  }
});

test("R5-P2-1 Kiro keeps tool-call history valid when the allowlist resolves to zero tools", () => {
  const body = caseBody(ALLOWLIST_CASES[4]);
  const history = {
    ...body,
    messages: [
      { role: "user", content: "go" },
      {
        role: "assistant",
        content: "",
        tool_calls: [
          { id: "call_1", type: "function", function: { name: "tool_a", arguments: "{}" } },
        ],
      },
      { role: "tool", tool_call_id: "call_1", content: "ok" },
      { role: "user", content: "again" },
    ],
  };
  const kiro = egress(FORMATS.KIRO, "claude-sonnet-4-5", history);
  assert.ok(!/\btool_c\b/.test(JSON.stringify(kiro)), "tool_c never reaches Kiro");
  assertNoLeakedInternalKeys(kiro, "kiro/history");
});

test("R5-P2-1 Gemini / Antigravity / gemini-cli keep all declarations + native allowlist", () => {
  for (const c of ALLOWLIST_CASES.slice(0, 4)) {
    const body = caseBody(c);
    const gemini = egress(FORMATS.GEMINI, "gemini-2.5-pro", body);
    const antigravity = egress(FORMATS.ANTIGRAVITY, "gemini-3-pro-preview", body);
    const cli = geminiCli(body);
    for (const [label, request] of [
      ["gemini", gemini],
      ["antigravity", rec(antigravity.request)],
      ["gemini-cli", rec(cli.request)],
    ] as Array<[string, Json]>) {
      const declared = list(dig(request, "tools", 0, "functionDeclarations")).map(
        (d) => rec(d).name
      );
      assert.deepEqual(declared, DECLARED, `${label}/${c.name}: every declaration kept`);
      assert.deepEqual(
        dig(request, "toolConfig", "functionCallingConfig"),
        { mode: c.mode, allowedFunctionNames: c.allowed },
        `${label}/${c.name}: native allowlist kept`
      );
    }
  }
});

// ---------------------------------------------------------------------------
// R5-P2-2: inline WAV / MP3 → input_audio
// ---------------------------------------------------------------------------

const DATA = "UklGRg==";
const SUPPORTED_AUDIO: Array<[string, "wav" | "mp3"]> = [
  ["audio/wav", "wav"],
  ["AUDIO/WAV", "wav"],
  ["audio/x-wav", "wav"],
  ["audio/wave", "wav"],
  ["audio/wav; codecs=1", "wav"],
  ["audio/mpeg", "mp3"],
  ["AUDIO/MPEG", "mp3"],
  ["audio/mp3", "mp3"],
  ["Audio/MP3", "mp3"],
];
const FILE_CONTROLS = ["audio/ogg", "audio/flac", "audio/webm", "application/pdf", "video/mp4"];

const inlinePart = (mime: string): Json => ({ inlineData: { mimeType: mime, data: DATA } });

/** Media on a user turn, a plain model turn and a model turn with a function call. */
function mediaBody(mime: string): Json {
  return {
    contents: [
      { role: "user", parts: [{ text: "listen" }, inlinePart(mime)] },
      { role: "model", parts: [{ text: "heard" }, inlinePart(mime)] },
      { role: "user", parts: [{ text: "again" }] },
      {
        role: "model",
        parts: [inlinePart(mime), { functionCall: { name: "lookup", args: {} } }],
      },
      { role: "user", parts: [{ functionResponse: { name: "lookup", response: { ok: 1 } } }] },
      { role: "user", parts: [{ text: "done?" }] },
    ],
    tools: [{ functionDeclarations: [{ name: "lookup", parameters: { type: "object" } }] }],
  };
}

const userMedia = (body: Json): Json =>
  rec(list(dig(body, "messages", 0, "content")).find((b) => rec(b).type !== "text"));

function geminiMedia(request: Json): unknown[] {
  const firstUser = list(request.contents).find((c) => rec(c).role === "user");
  return list(rec(firstUser).parts).filter((p) => rec(p).inlineData || rec(p).fileData);
}

function assertGeminiRoundTrip(body: Json, mime: string, label: string): void {
  const expected = [{ inlineData: { mimeType: mime, data: DATA } }];
  const gemini = egress(FORMATS.GEMINI, "gemini-2.5-pro", body);
  const antigravity = egress(FORMATS.ANTIGRAVITY, "gemini-3-pro-preview", body);
  const cli = geminiCli(body);
  assert.deepEqual(geminiMedia(gemini), expected, `gemini/${label}`);
  assert.deepEqual(geminiMedia(rec(antigravity.request)), expected, `antigravity/${label}`);
  assert.deepEqual(geminiMedia(rec(cli.request)), expected, `gemini-cli/${label}`);
}

function assertNonGeminiClean(body: Json, label: string): void {
  assertNoLeakedInternalKeys(egress(FORMATS.CLAUDE, "claude-sonnet-4-5", body), `claude/${label}`);
  assertNoLeakedInternalKeys(egress(FORMATS.OPENAI_RESPONSES, "gpt-4o", body), `resp/${label}`);
  assertNoLeakedInternalKeys(egress(FORMATS.CURSOR, "gpt-4o", body), `cursor/${label}`);
  assertNoLeakedInternalKeys(egress(FORMATS.KIRO, "claude-sonnet-4-5", body), `kiro/${label}`);
}

for (const [mime, format] of SUPPORTED_AUDIO) {
  test(`R5-P2-2 inline ${mime} → input_audio (${format}) with exact Gemini round-trip`, () => {
    const body = ingress(mediaBody(mime));
    const expectedIngress = {
      type: "input_audio",
      input_audio: { data: DATA, format },
      mime_type: mime,
    };
    assert.deepEqual(userMedia(body), expectedIngress);
    const assistantAudio = collect(body.messages, (n) => n.type === "input_audio");
    assert.equal(assistantAudio.length, 3, "user, model and model+functionCall turns");

    // OpenAI Chat: strict input_audio, zero metadata, caller's blocks untouched.
    const out = egress(FORMATS.OPENAI, "gpt-4o", body);
    assertNoLeakedInternalKeys(out, `openai/${mime}`);
    assert.deepEqual(userMedia(out), { type: "input_audio", input_audio: { data: DATA, format } });
    // Only the user turn keeps input_audio: OpenAI Chat assistant turns carry only text /
    // refusal, so both model turns keep the audio as readable text, no base64 (R13-P2-1).
    assert.equal(collect(out, (n) => n.type === "input_audio").length, 1);
    const assistants = (out.messages as Json[]).filter((m) => m.role === "assistant");
    const audioText = `[Attached audio (${mime})]`;
    assert.equal(collect(assistants, (n) => n.type === "text" && n.text === audioText).length, 2);
    assert.equal(JSON.stringify(assistants).includes(DATA), false, "no base64 dump");
    const messages = body.messages;
    const snapshot = structuredClone(messages);
    filterToOpenAIFormat({ ...body });
    assert.deepEqual(messages, snapshot, "filterToOpenAIFormat does not mutate input blocks");

    assertGeminiRoundTrip(body, mime, mime);
    assertNonGeminiClean(body, mime);
  });
}

for (const mime of FILE_CONTROLS) {
  test(`R5-P2-2 control: inline ${mime} stays a file block`, () => {
    const body = ingress(mediaBody(mime));
    const fileData = `data:${mime};base64,${DATA}`;
    assert.deepEqual(userMedia(body), {
      type: "file",
      file: { file_data: fileData },
      mime_type: mime,
    });
    const out = egress(FORMATS.OPENAI, "gpt-4o", body);
    assertNoLeakedInternalKeys(out, `openai/${mime}`);
    assert.deepEqual(userMedia(out), { type: "file", file: { file_data: fileData } });
    assertGeminiRoundTrip(body, mime, mime);
    assertNonGeminiClean(body, mime);
  });
}

test("R5-P2-2 Gemini helpers prefer an explicit audio MIME and keep the format fallback", () => {
  const withMime = [
    { type: "input_audio", input_audio: { data: DATA, format: "wav" }, mime_type: "audio/x-wav" },
    { type: "input_audio", input_audio: { data: DATA, format: "mp3" }, mimeType: "audio/mp3" },
  ];
  const expected = [
    { inlineData: { mimeType: "audio/x-wav", data: DATA } },
    { inlineData: { mimeType: "audio/mp3", data: DATA } },
  ];
  assert.deepEqual(convertOpenAIContentToParts(withMime), expected);
  assert.deepEqual(parseContentParts(withMime), expected);

  const noMime = [
    { type: "input_audio", input_audio: { data: DATA, format: "wav" } },
    { type: "input_audio", input_audio: { data: DATA, format: "mp3" }, mime_type: "  " },
  ];
  const fallback = [
    { inlineData: { mimeType: "audio/wav", data: DATA } },
    { inlineData: { mimeType: "audio/mpeg", data: DATA } },
  ];
  assert.deepEqual(convertOpenAIContentToParts(noMime), fallback);
  assert.deepEqual(parseContentParts(noMime), fallback);

  // gemini-cli: a data: URI inside input_audio.data still wins.
  assert.deepEqual(
    parseContentParts([
      {
        type: "input_audio",
        input_audio: { data: `data:audio/ogg;base64,${DATA}`, format: "wav" },
        mime_type: "audio/wav",
      },
    ]),
    [{ inlineData: { mimeType: "audio/ogg", data: DATA } }]
  );
});
