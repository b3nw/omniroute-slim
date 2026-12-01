// /v1beta (agy / @google/genai) parity — Round 6 review remediation regressions:
//   - R6-P2-1: a native Gemini response schema only becomes a portable OpenAI
//     `response_format: { type: "json_schema" }` when it is an OpenAI-compatible
//     object root (`type: "object"`, no root anyOf / oneOf / allOf / $ref) and the
//     MIME type is JSON (or omitted). Non-object roots (ARRAY, scalars, enums,
//     combinators, nullable unions, missing type) and non-JSON MIME types
//     (`text/x.enum`, `text/csv`, ...) never emit json_schema / json_object; every
//     non-Gemini egress (OpenAI Chat, OpenAI Responses, Anthropic Claude incl. the
//     Antigravity Claude shape, Cursor, Kiro) receives accurate system guidance
//     instead (never "Respond ONLY with the JSON object"), while Gemini /
//     Antigravity / gemini-cli round-trip the exact native fields with zero
//     injected prompt text.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-v1beta-agy-r6-"));

const { convertGeminiToInternal } =
  await import("../../src/app/api/v1beta/models/[...path]/convertGeminiToInternal.ts");
const { translateChatRequestToGeminiCli } =
  await import("../../open-sse/translator/request/geminiCli.ts");
const { translateRequest } = await import("../../open-sse/translator/index.ts");
const { FORMATS } = await import("../../open-sse/translator/formats.ts");
const { filterToOpenAIFormat } = await import("../../open-sse/translator/helpers/openaiHelper.ts");
const hints = await import("../../open-sse/translator/helpers/geminiV1betaHints.ts");
const { openaiToClaudeRequest, openaiToClaudeRequestForAntigravity } =
  await import("../../open-sse/translator/request/openai-to-claude.ts");
const { openaiToOpenAIResponsesRequest } =
  await import("../../open-sse/translator/request/openai-responses.ts");
const { buildCursorRequest } =
  await import("../../open-sse/translator/request/openai-to-cursor.ts");
const { buildKiroPayload } = await import("../../open-sse/translator/request/openai-to-kiro.ts");

type Json = Record<string, unknown>;
type HintFn = (body: unknown) => unknown;

// Resolved lazily so a missing export fails the individual test, not the whole file.
const hintFn = (name: string): HintFn => {
  const fn = (hints as unknown as Record<string, unknown>)[name];
  assert.equal(typeof fn, "function", `geminiV1betaHints exports ${name}`);
  return fn as HintFn;
};

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

const rec = (value: unknown): Json =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Json) : {};
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

function findLeakedInternalKeys(payload: unknown, at = "$", found: string[] = []): string[] {
  if (Array.isArray(payload)) {
    payload.forEach((item, i) => findLeakedInternalKeys(item, `${at}[${i}]`, found));
  } else if (payload && typeof payload === "object") {
    for (const [key, value] of Object.entries(payload)) {
      if (key.startsWith("_omniroute")) found.push(`${at}.${key}`);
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

/** Every string leaf in `payload`. */
function strings(payload: unknown, out: string[] = []): string[] {
  if (typeof payload === "string") out.push(payload);
  else if (Array.isArray(payload)) payload.forEach((item) => strings(item, out));
  else if (payload && typeof payload === "object") {
    for (const value of Object.values(payload)) strings(value, out);
  }
  return out;
}

/** Text of an OpenAI message `content` (string or text parts). */
function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  return list(content)
    .map((part) => rec(part).text)
    .filter((text): text is string => typeof text === "string")
    .join("\n");
}

const USER_TEXT = "classify this review";
const SYSTEM_TEXT = "Be terse.";

function geminiBody(generationConfig?: Json, opts: { system?: boolean; tools?: Json } = {}): Json {
  return {
    ...(opts.system ? { systemInstruction: { parts: [{ text: SYSTEM_TEXT }] } } : {}),
    contents: [{ role: "user", parts: [{ text: USER_TEXT }] }],
    ...(generationConfig ? { generationConfig } : {}),
    ...(opts.tools ?? {}),
  };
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

type Target = "openai" | "responses" | "claude" | "claude-ag" | "cursor" | "kiro";

function nonGeminiOutputs(body: Json): Array<[Target, Json]> {
  return [
    ["openai", egress(FORMATS.OPENAI, "gpt-4o", body)],
    ["responses", egress(FORMATS.OPENAI_RESPONSES, "gpt-4o", body)],
    ["claude", egress(FORMATS.CLAUDE, "claude-sonnet-4-5", body)],
    [
      "claude-ag",
      openaiToClaudeRequestForAntigravity(
        "claude-sonnet-4-5",
        structuredClone(body),
        false
      ) as Json,
    ],
    ["cursor", egress(FORMATS.CURSOR, "gpt-4o", body)],
    ["kiro", egress(FORMATS.KIRO, "claude-sonnet-4-5", body)],
  ];
}

/** The system-level text each target carries (where format guidance must land). */
function systemText(target: Target, out: Json): string {
  switch (target) {
    case "openai":
      return list(out.messages)
        .filter((m) => rec(m).role === "system")
        .map((m) => textOf(rec(m).content))
        .join("\n");
    case "responses":
      return typeof out.instructions === "string" ? out.instructions : "";
    case "claude":
    case "claude-ag":
      return list(out.system)
        .map((block) => String(rec(block).text ?? ""))
        .join("\n");
    case "cursor":
      return list(out.messages)
        .map((m) => textOf(rec(m).content))
        .filter((text) => text.startsWith("[System Instructions]"))
        .join("\n");
    case "kiro":
      return strings(out)
        .filter((text) => text.includes("<system-reminder>"))
        .join("\n");
  }
}

const isPortableJsonFormat = (node: Json) =>
  node.type === "json_schema" || node.type === "json_object";

/**
 * Non-Gemini fallback: no json_schema / json_object anywhere, accurate guidance in the
 * system slot (never "JSON object"), original system text kept in a single system turn.
 */
function assertNonGeminiFallback(body: Json, words: RegExp[], label: string, sys = false): void {
  for (const [target, out] of nonGeminiOutputs(body)) {
    const where = `${target}/${label}`;
    assert.deepEqual(findLeakedInternalKeys(out), [], `${where}: leaked internal keys`);
    assert.deepEqual(collect(out, isPortableJsonFormat), [], `${where}: portable JSON format`);
    assert.equal(out.response_format, undefined, `${where}: response_format`);
    assert.equal(rec(out.text).format, undefined, `${where}: text.format`);
    const text = systemText(target, out);
    for (const word of words) assert.match(text, word, `${where}: guidance mentions ${word}`);
    assert.doesNotMatch(text, /JSON object/i, `${where}: never "JSON object"`);
    if (sys) assert.ok(text.includes(SYSTEM_TEXT), `${where}: original system text kept`);
    if (target === "openai") {
      const systems = list(out.messages).filter((m) => rec(m).role === "system");
      assert.equal(systems.length, 1, `${where}: single system message`);
      assert.equal(rec(list(out.messages)[0]).role, "system", `${where}: system first`);
    }
    if (target === "responses") {
      const developer = list(out.input).filter((item) => rec(item).role === "developer");
      assert.deepEqual(developer, [], `${where}: instructions never shunted into input`);
    }
    if (target === "cursor") {
      assert.equal(text.split("[System Instructions]").length, 2, `${where}: one system turn`);
    }
  }
}

/** Every text Gemini egress sends (systemInstruction + contents). */
function geminiTexts(request: Json): string[] {
  return [
    ...list(rec(request.systemInstruction).parts),
    ...list(request.contents).flatMap((c) => list(rec(c).parts)),
  ]
    .map((part) => rec(part).text)
    .filter((text): text is string => typeof text === "string");
}

function geminiRequests(body: Json): Array<[string, Json]> {
  return [
    ["gemini", egress(FORMATS.GEMINI, "gemini-2.5-pro", body)],
    ["antigravity", rec(egress(FORMATS.ANTIGRAVITY, "gemini-3-pro-preview", body).request)],
    ["gemini-cli", rec(geminiCli(body).request)],
  ];
}

/** Gemini family: exact native response fields, and the prompt is byte-identical
 *  to the same request without any response format. */
function assertGeminiVerbatim(raw: Json, expected: Json, label: string): void {
  const body = ingress(raw);
  const plain = ingress({ ...raw, generationConfig: undefined });
  const baseline = new Map(geminiRequests(plain));
  for (const [target, request] of geminiRequests(body)) {
    const gc = rec(request.generationConfig);
    for (const [key, value] of Object.entries(expected)) {
      assert.deepEqual(gc[key], value, `${target}/${label}: verbatim ${key}`);
    }
    const texts = geminiTexts(request);
    assert.ok(texts.includes(USER_TEXT), `${target}/${label}: user text kept`);
    assert.deepEqual(
      texts,
      geminiTexts(baseline.get(target) ?? {}),
      `${target}/${label}: zero injected prompt text`
    );
  }
}

/** Ingress keeps the exact hint, emits no portable format, and never touches messages. */
function assertIngressHintOnly(raw: Json, label: string): Json {
  const body = ingress(raw);
  const gc = rec(raw.generationConfig);
  assert.equal(body.response_format, undefined, `${label}: ingress response_format`);
  const hint: Json = {};
  for (const key of ["responseMimeType", "responseSchema", "responseJsonSchema"]) {
    if (gc[key] !== undefined) hint[key] = gc[key];
  }
  assert.deepEqual(body._omnirouteGeminiResponseFormat, hint, `${label}: verbatim hint`);
  const plain = ingress({ ...raw, generationConfig: undefined });
  assert.deepEqual(body.messages, plain.messages, `${label}: ingress messages untouched`);
  return body;
}

/** Native fields Gemini-family egress must reproduce. */
function expectedNative(gc: Json): Json {
  const out: Json = { responseMimeType: gc.responseMimeType ?? "application/json" };
  if (gc.responseSchema !== undefined) out.responseSchema = gc.responseSchema;
  if (gc.responseJsonSchema !== undefined) out.responseJsonSchema = gc.responseJsonSchema;
  return out;
}

// ---------------------------------------------------------------------------
// R6-P2-1: non-object / OpenAI-incompatible response schemas
// ---------------------------------------------------------------------------

type FormatCase = { name: string; gc: Json; words: RegExp[] };

const ARRAY_GC: Json = {
  responseMimeType: "application/json",
  responseSchema: { type: "ARRAY", items: { type: "STRING" } },
};
const ENUM_GC: Json = {
  responseMimeType: "text/x.enum",
  responseSchema: { type: "STRING", enum: ["positive", "negative"] },
};

const NON_OBJECT_CASES: FormatCase[] = [
  { name: "ARRAY responseSchema", gc: ARRAY_GC, words: [/"array"/, /"string"/] },
  {
    name: "INTEGER responseSchema",
    gc: { responseMimeType: "application/json", responseSchema: { type: "INTEGER" } },
    words: [/"integer"/],
  },
  {
    name: "BOOLEAN responseSchema",
    gc: { responseSchema: { type: "BOOLEAN" } },
    words: [/"boolean"/],
  },
  {
    name: "NUMBER responseSchema",
    gc: { responseMimeType: "application/json; charset=utf-8", responseSchema: { type: "NUMBER" } },
    words: [/"number"/],
  },
  {
    name: "lowercase array responseJsonSchema",
    gc: {
      responseMimeType: "application/json",
      responseJsonSchema: { type: "array", items: { type: "string" } },
    },
    words: [/"array"/, /"string"/],
  },
  {
    name: "root anyOf",
    gc: { responseJsonSchema: { anyOf: [{ type: "string" }, { type: "integer" }] } },
    words: [/"anyOf"/],
  },
  {
    name: "root oneOf",
    gc: {
      responseMimeType: "application/json",
      responseJsonSchema: { oneOf: [{ type: "string" }, { type: "number" }] },
    },
    words: [/"oneOf"/],
  },
  {
    name: "root allOf",
    gc: {
      responseJsonSchema: { allOf: [{ type: "object", properties: { a: { type: "string" } } }] },
    },
    words: [/"allOf"/],
  },
  {
    name: "object root with anyOf",
    gc: {
      responseJsonSchema: {
        type: "object",
        properties: { a: { type: "string" }, b: { type: "string" } },
        anyOf: [{ required: ["a"] }, { required: ["b"] }],
      },
    },
    words: [/"anyOf"/, /"object"/],
  },
  {
    name: "root $ref",
    gc: { responseJsonSchema: { $ref: "#/$defs/Item", $defs: { Item: { type: "object" } } } },
    words: [/"\$ref"/],
  },
  {
    name: 'type ["object","null"]',
    gc: { responseJsonSchema: { type: ["object", "null"], properties: { a: { type: "string" } } } },
    words: [/"object"/, /"null"/],
  },
  {
    name: 'uppercase type ["OBJECT","NULL"]',
    gc: {
      responseMimeType: "application/json",
      responseSchema: { type: ["OBJECT", "NULL"], properties: { a: { type: "STRING" } } },
    },
    words: [/"object"/, /"null"/],
  },
  {
    name: "missing type",
    gc: { responseJsonSchema: { properties: { a: { type: "string" } } } },
    words: [/"properties"/],
  },
  {
    name: "text/csv + OBJECT schema",
    gc: {
      responseMimeType: "text/csv",
      responseSchema: { type: "OBJECT", properties: { row: { type: "STRING" } } },
    },
    words: [/text\/csv/, /"object"/],
  },
  {
    name: "text/plain + OBJECT schema",
    gc: {
      responseMimeType: "text/plain; charset=utf-8",
      responseSchema: { type: "OBJECT", properties: { row: { type: "STRING" } } },
    },
    words: [/text\/plain/, /"object"/],
  },
];

for (const c of NON_OBJECT_CASES) {
  test(`R6-P2-1 ${c.name}: hint only at ingress, guidance on every non-Gemini target`, () => {
    const body = assertIngressHintOnly(geminiBody(c.gc), c.name);
    assertNonGeminiFallback(body, c.words, c.name);
  });

  test(`R6-P2-1 ${c.name}: Gemini / Antigravity / gemini-cli round-trip verbatim`, () => {
    assertGeminiVerbatim(geminiBody(c.gc), expectedNative(c.gc), c.name);
  });
}

test("R6-P2-1 ARRAY schema with an existing systemInstruction keeps one system turn", () => {
  const body = assertIngressHintOnly(geminiBody(ARRAY_GC, { system: true }), "ARRAY+system");
  assertNonGeminiFallback(body, [/"array"/, /"string"/], "ARRAY+system", true);
  const openai = egress(FORMATS.OPENAI, "gpt-4o", body);
  const first = textOf(rec(list(openai.messages)[0]).content);
  assert.ok(first.startsWith(SYSTEM_TEXT), "original system text leads the system message");
  const responses = egress(FORMATS.OPENAI_RESPONSES, "gpt-4o", body);
  assert.ok(String(responses.instructions).startsWith(SYSTEM_TEXT), "instructions keep original");
  assertGeminiVerbatim(geminiBody(ARRAY_GC, { system: true }), expectedNative(ARRAY_GC), "sys");
});

test("R6-P2-1 Claude never claims a JSON object for a non-object schema", () => {
  const body = ingress(geminiBody(ARRAY_GC));
  for (const out of [
    openaiToClaudeRequest("claude-sonnet-4-5", body, false) as Json,
    openaiToClaudeRequestForAntigravity("claude-sonnet-4-5", body, false) as Json,
  ]) {
    assert.doesNotMatch(JSON.stringify(out.system ?? ""), /Respond ONLY with the JSON object/);
    assert.match(systemText("claude", out), /"array"/);
  }
});

// ---------------------------------------------------------------------------
// R6-P2-1: text/x.enum
// ---------------------------------------------------------------------------

const ENUM_CASES: FormatCase[] = [
  { name: "text/x.enum + STRING enum", gc: ENUM_GC, words: [/positive/, /negative/] },
  { name: "text/x.enum without schema", gc: { responseMimeType: "text/x.enum" }, words: [/enum/i] },
  {
    name: "text/x.enum + OBJECT schema",
    gc: {
      responseMimeType: "text/x.enum",
      responseSchema: { type: "OBJECT", properties: { label: { type: "STRING" } } },
    },
    words: [/enum/i, /"object"/],
  },
];

for (const c of ENUM_CASES) {
  test(`R6-P2-1 ${c.name}: enum guidance on non-Gemini, verbatim on Gemini family`, () => {
    const body = assertIngressHintOnly(geminiBody(c.gc), c.name);
    assertNonGeminiFallback(body, c.words, c.name);
    assertNonGeminiFallback(ingress(geminiBody(c.gc, { system: true })), c.words, c.name, true);
    assertGeminiVerbatim(geminiBody(c.gc), c.gc, c.name);
  });
}

test("R6-P2-1 text/x.enum guidance lists the exact allowed values", () => {
  const out = egress(FORMATS.OPENAI, "gpt-4o", ingress(geminiBody(ENUM_GC)));
  assert.match(systemText("openai", out), /positive, negative/);
});

// ---------------------------------------------------------------------------
// Valid controls: portable response_format unchanged, no duplicate guidance
// ---------------------------------------------------------------------------

const OBJECT_SCHEMA = {
  type: "OBJECT",
  properties: { answer: { type: "STRING" } },
  required: ["answer"],
};
const PORTABLE_OBJECT = {
  type: "object",
  properties: { answer: { type: "string" } },
  required: ["answer"],
};
const NESTED_JSON_SCHEMA = {
  type: "object",
  properties: {
    pick: { anyOf: [{ type: "string" }, { type: "integer" }] },
    item: { $ref: "#/$defs/Item" },
  },
  $defs: { Item: { type: "object", properties: { id: { type: "string" } } } },
};

const OBJECT_CONTROLS: Array<{ name: string; gc: Json; schema: Json }> = [
  {
    name: "OBJECT + application/json",
    gc: { responseMimeType: "application/json", responseSchema: OBJECT_SCHEMA },
    schema: PORTABLE_OBJECT,
  },
  {
    name: "OBJECT + application/json; charset=utf-8",
    gc: { responseMimeType: "application/json; charset=utf-8", responseSchema: OBJECT_SCHEMA },
    schema: PORTABLE_OBJECT,
  },
  { name: "OBJECT, MIME omitted", gc: { responseSchema: OBJECT_SCHEMA }, schema: PORTABLE_OBJECT },
  {
    name: "object responseJsonSchema with nested anyOf/$ref",
    gc: { responseMimeType: "application/json", responseJsonSchema: NESTED_JSON_SCHEMA },
    schema: NESTED_JSON_SCHEMA,
  },
];

for (const c of OBJECT_CONTROLS) {
  test(`R6 control ${c.name}: portable json_schema kept, no fallback guidance`, () => {
    const body = ingress(geminiBody(c.gc));
    const expected = { type: "json_schema", json_schema: { name: "response", schema: c.schema } };
    assert.deepEqual(body.response_format, expected);

    const openai = egress(FORMATS.OPENAI, "gpt-4o", body);
    assert.deepEqual(openai.response_format, expected);
    assert.equal(list(openai.messages).filter((m) => rec(m).role === "system").length, 0);
    assert.deepEqual(findLeakedInternalKeys(openai), []);

    const responses = egress(FORMATS.OPENAI_RESPONSES, "gpt-4o", body);
    assert.equal(rec(rec(responses.text).format).type, "json_schema");
    assert.deepEqual(rec(rec(responses.text).format).schema, c.schema);
    assert.equal(systemText("responses", responses), "", "no duplicate fallback instructions");

    const cursor = egress(FORMATS.CURSOR, "gpt-4o", body);
    assert.equal(systemText("cursor", cursor), "", "cursor: no duplicate fallback guidance");
    // R12-P2-2: Kiro drops response_format, so the portable schema is inlined exactly once.
    const kiro = systemText("kiro", egress(FORMATS.KIRO, "claude-sonnet-4-5", body));
    assert.equal(kiro.split("conforms to this JSON schema").length - 1, 1, "kiro: schema once");
    const schemaJson = kiro.slice(kiro.indexOf("\n{") + 1, kiro.indexOf("\n</system-reminder>"));
    assert.deepEqual(JSON.parse(schemaJson), c.schema, "kiro: portable schema");

    assertGeminiVerbatim(geminiBody(c.gc), expectedNative(c.gc), c.name);
  });
}

const MIME_ONLY: Array<[string, Json]> = [
  ["application/json", { type: "json_object" }],
  ["application/json; charset=utf-8", { type: "json_object" }],
  ["text/plain", { type: "text" }],
  ["text/plain; charset=utf-8", { type: "text" }],
];

const systemCount = (out: Json) =>
  list(out.messages).filter((m) => rec(m).role === "system").length;

for (const [mime, format] of MIME_ONLY) {
  // R7-P2-1: OpenAI JSON mode needs "json" in the prompt, so a JSON MIME type whose
  // prompt lacks it gets one JSON system instruction; text/plain never does.
  const jsonMode = format.type === "json_object";
  test(`R6 control mime-only ${mime} → ${String(format.type)}`, () => {
    const body = ingress(geminiBody({ responseMimeType: mime }));
    assert.deepEqual(body.response_format, format);
    const openai = egress(FORMATS.OPENAI, "gpt-4o", body);
    assert.deepEqual(openai.response_format, format);
    assert.equal(systemCount(openai), jsonMode ? 1 : 0, "system messages");
    for (const [target, out] of nonGeminiOutputs(body)) {
      assert.deepEqual(findLeakedInternalKeys(out), [], `${target}: leaked internal keys`);
      const text = systemText(target, out);
      if (jsonMode) assert.match(text, /json/i, `${target}: JSON guidance in system slot`);
      else assert.doesNotMatch(text, /json/i, `${target}: no JSON guidance`);
    }
    for (const [target, request] of geminiRequests(body)) {
      assert.equal(rec(request.generationConfig).responseMimeType, mime, `${target}: exact MIME`);
    }
    assertGeminiVerbatim(geminiBody({ responseMimeType: mime }), { responseMimeType: mime }, mime);

    // A prompt that already mentions "json" never gets extra guidance.
    const mentions = ingress({
      contents: [{ role: "user", parts: [{ text: `${USER_TEXT} as json` }] }],
      generationConfig: { responseMimeType: mime },
    });
    assert.equal(systemCount(egress(FORMATS.OPENAI, "gpt-4o", mentions)), 0);
  });
}

// ---------------------------------------------------------------------------
// Shared helpers: purity, idempotency, schema / MIME normalization
// ---------------------------------------------------------------------------

test("R6 helpers normalize MIME, lowercase schema types, and classify object roots", () => {
  const normalize = hintFn("normalizeBaseMimeType");
  assert.equal(normalize(" Application/JSON; charset=utf-8 "), "application/json");
  assert.equal(normalize("text/x.enum"), "text/x.enum");
  assert.equal(normalize(undefined), "");
  assert.equal(normalize(42), "");

  const lower = hintFn("lowercaseGeminiSchemaTypes");
  assert.deepEqual(
    lower({
      type: ["OBJECT", "NULL"],
      properties: { type: { type: "STRING", enum: ["UPPER", "lower"] } },
      items: [{ type: "INTEGER" }],
    }),
    {
      type: ["object", "null"],
      properties: { type: { type: "string", enum: ["UPPER", "lower"] } },
      items: [{ type: "integer" }],
    }
  );

  const isObjectRoot = hintFn("isOpenAIObjectRootJsonSchema");
  assert.equal(isObjectRoot({ type: "object", properties: {} }), true);
  assert.equal(isObjectRoot({ type: "object", properties: { a: { anyOf: [] } } }), true);
  for (const schema of [
    { type: "array" },
    { type: "OBJECT" },
    { type: ["object", "null"] },
    { type: "object", anyOf: [] },
    { type: "object", oneOf: [] },
    { type: "object", allOf: [] },
    { type: "object", $ref: "#/x" },
    { properties: {} },
    null,
    [],
    "object",
  ]) {
    assert.equal(isObjectRoot(schema), false, JSON.stringify(schema));
  }
});

test("R6 applyGeminiV1betaHintsForNonGemini is pure, idempotent, and appends cleanly", () => {
  const apply = hintFn("applyGeminiV1betaHintsForNonGemini");
  const hint = { _omnirouteGeminiResponseFormat: ARRAY_GC };

  // String system content.
  const body: Json = {
    messages: [
      { role: "system", content: "existing" },
      { role: "user", content: "x" },
    ],
    ...hint,
  };
  const snapshot = structuredClone(body);
  const once = rec(apply(body));
  assert.deepEqual(body, snapshot, "caller body untouched");
  assert.notEqual(once.messages, body.messages, "messages array cloned");
  const sys = textOf(rec(list(once.messages)[0]).content);
  assert.ok(sys.startsWith("existing\n\n"), "guidance appended after original text");
  assert.match(sys, /"array"/);
  assert.equal(list(once.messages).length, 2, "no extra message");
  const twice = rec(apply(once));
  assert.deepEqual(twice, once, "second application is a no-op");

  // Array system content.
  const parts = [{ type: "text", text: "existing" }];
  const arrayBody: Json = { messages: [{ role: "system", content: parts }], ...hint };
  const arrayOnce = rec(apply(arrayBody));
  assert.deepEqual(parts, [{ type: "text", text: "existing" }], "caller content array untouched");
  const arrayContent = list(rec(list(arrayOnce.messages)[0]).content);
  assert.equal(arrayContent.length, 2);
  assert.deepEqual(arrayContent[0], parts[0]);
  assert.match(String(rec(arrayContent[1]).text), /^\n\n[\s\S]*"array"/);
  assert.deepEqual(rec(apply(arrayOnce)), arrayOnce, "idempotent on array content");

  // No system message → one is prepended.
  const bare = rec(apply({ messages: [{ role: "user", content: "x" }], ...hint }));
  assert.equal(rec(list(bare.messages)[0]).role, "system");
  assert.equal(list(bare.messages).length, 2);

  // Portable response_format already present → nothing to add.
  const portable = { messages: [{ role: "user", content: "x" }], response_format: {}, ...hint };
  assert.equal(apply(portable), portable, "no duplicate guidance when response_format is set");
  // No hint / mime-only JSON → untouched.
  const plain = { messages: [{ role: "user", content: "x" }] };
  assert.equal(apply(plain), plain);
  const mimeOnly = {
    messages: [{ role: "user", content: "x" }],
    _omnirouteGeminiResponseFormat: { responseMimeType: "application/json" },
  };
  assert.equal(apply(mimeOnly), mimeOnly);
  // A non-record schema value never serializes "undefined".
  const malformed = {
    messages: [{ role: "user", content: "x" }],
    _omnirouteGeminiResponseFormat: { responseSchema: "ARRAY" },
  };
  assert.equal(apply(malformed), malformed);
});

test("R6 non-Gemini translators never mutate the caller's body or messages", () => {
  for (const gc of [ARRAY_GC, ENUM_GC]) {
    for (const system of [false, true]) {
      const body = ingress(geminiBody(gc, { system }));
      const messages = body.messages;
      const snapshot = structuredClone(body);
      openaiToClaudeRequest("claude-sonnet-4-5", body, false);
      openaiToClaudeRequestForAntigravity("claude-sonnet-4-5", body, false);
      openaiToOpenAIResponsesRequest("gpt-4o", body, false, null);
      buildCursorRequest("gpt-4o", body, false, null);
      buildKiroPayload("claude-sonnet-4-5", body, false, null);
      const filtered = filterToOpenAIFormat({ ...body }) as Json;
      assert.deepEqual(body, snapshot, "caller body untouched");
      assert.equal(body.messages, messages, "caller messages array kept");
      assert.match(systemText("openai", filtered), gc === ENUM_GC ? /positive/ : /"array"/);
      assert.deepEqual(findLeakedInternalKeys(filtered), []);
    }
  }
});

// ---------------------------------------------------------------------------
// R5 + R6 composition: allowlist + non-object schema in one request
// ---------------------------------------------------------------------------

const DECLARED = ["tool_a", "tool_b", "tool_c"];
const COMBINED_TOOLS: Json = {
  tools: [
    {
      functionDeclarations: DECLARED.map((name) => ({
        name,
        description: `${name} description`,
        parameters: { type: "object", properties: { q: { type: "string" } } },
      })),
    },
  ],
  toolConfig: {
    functionCallingConfig: { mode: "ANY", allowedFunctionNames: ["tool_a", "tool_b"] },
  },
};

function toolNames(target: Target, out: Json): unknown[] {
  if (target === "kiro") {
    return collect(out, (n) => !!n.toolSpecification).map((n) => rec(n.toolSpecification).name);
  }
  return list(out.tools).map((t) => rec(rec(t).function).name ?? rec(t).name);
}

test("R6 + R5 combined: allowlist AND format guidance on every non-Gemini target", () => {
  const raw = geminiBody(ARRAY_GC, { system: true, tools: COMBINED_TOOLS });
  const body = assertIngressHintOnly(raw, "combined");
  const snapshot = structuredClone(body);
  const { tools, messages } = body;

  assertNonGeminiFallback(body, [/"array"/, /"string"/], "combined", true);
  for (const [target, out] of nonGeminiOutputs(body)) {
    const names = toolNames(target, out).map((name) => String(name).replace(/^proxy_/, ""));
    assert.deepEqual(names, ["tool_a", "tool_b"], `${target}: only allowed tools`);
    assert.ok(!/\btool_c\b/.test(JSON.stringify(out)), `${target}: tool_c never leaks`);
  }

  openaiToClaudeRequest("claude-sonnet-4-5", body, false);
  openaiToClaudeRequestForAntigravity("claude-sonnet-4-5", body, false);
  openaiToOpenAIResponsesRequest("gpt-4o", body, false, null);
  buildCursorRequest("gpt-4o", body, false, null);
  buildKiroPayload("claude-sonnet-4-5", body, false, null);
  filterToOpenAIFormat({ ...body });
  assert.deepEqual(body, snapshot, "caller body untouched");
  assert.equal(body.tools, tools, "caller tools array kept");
  assert.equal(body.messages, messages, "caller messages array kept");
  assert.equal(list(tools).length, DECLARED.length, "caller tools length kept");

  for (const [target, request] of geminiRequests(body)) {
    const declared = list(rec(list(request.tools)[0]).functionDeclarations).map((d) => rec(d).name);
    assert.deepEqual(declared, DECLARED, `${target}: every declaration kept`);
    assert.deepEqual(
      rec(request.toolConfig).functionCallingConfig,
      { mode: "ANY", allowedFunctionNames: ["tool_a", "tool_b"] },
      `${target}: native toolConfig kept`
    );
  }
  assertGeminiVerbatim(raw, expectedNative(ARRAY_GC), "combined");
});
