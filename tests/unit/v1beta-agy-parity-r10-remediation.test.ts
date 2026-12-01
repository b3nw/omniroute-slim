// /v1beta (agy / @google/genai) parity — Round 10 review remediation regressions:
//   - R10-P2-1: a Gemini (OpenAPI 3.0) `Schema` reaches non-Gemini targets as portable
//     JSON Schema. One zero-import leaf helper (`convertGeminiSchemaToJsonSchema`)
//     lowercases types, turns `nullable: true` into a real null union (type widening,
//     `enum` + null, combinator branch or an `anyOf` wrapper), strips Gemini-only
//     keywords, coerces protobuf int64 numeric strings, and recurses by schema position
//     so user property names (`type`, `nullable`, `enum`, ...) and literal data
//     (`enum`, `const`, `default`, `examples`, `required`) are never rewritten. A
//     nullable root is not an OpenAI object root, so it falls back to system guidance
//     with a valid JSON Schema, while Gemini / Antigravity / gemini-cli keep the exact
//     caller schema verbatim. Tool `parameters` are converted at ingress too.
//   - R10-P2-2: when the Gemini allowlist leaves no callable tool (or the mode is NONE),
//     Kiro gets zero tool specs and its tool history flattened into text (no synthesized
//     schema, no orphaned toolUses / toolResults), Claude gets no tool_use / tool_result
//     blocks without a `tools` array, and a partial allowlist only neutralizes the
//     excluded historical calls / results on Kiro. Ordinary requests without `tools`
//     keep synthesizing the history schema, and no `_omniroute*` key ever leaks.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-v1beta-agy-r10-"));

const { convertGeminiToInternal } =
  await import("../../src/app/api/v1beta/models/[...path]/convertGeminiToInternal.ts");
const { translateChatRequestToGeminiCli } =
  await import("../../open-sse/translator/request/geminiCli.ts");
const { translateRequest } = await import("../../open-sse/translator/index.ts");
const { FORMATS } = await import("../../open-sse/translator/formats.ts");
const hints = await import("../../open-sse/translator/helpers/geminiV1betaHints.ts");
const kiroHelpers =
  await import("../../open-sse/translator/request/openai-to-kiro/messageHelpers.ts");
const { buildKiroPayload } = await import("../../open-sse/translator/request/openai-to-kiro.ts");
const { openaiToClaudeRequest, openaiToClaudeRequestForAntigravity } =
  await import("../../open-sse/translator/request/openai-to-claude.ts");
const { cleanJSONSchemaForAntigravity } =
  await import("../../open-sse/translator/helpers/geminiHelper.ts");

// The schema converter is new in this round; a missing module fails only its tests.
const HELPER_PATH = "open-sse/translator/helpers/geminiSchemaToJsonSchema.ts";
let schemaMod: Record<string, unknown> = {};
try {
  schemaMod = await import("../../open-sse/translator/helpers/geminiSchemaToJsonSchema.ts");
} catch {
  schemaMod = {};
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>;
type Fn = (...args: unknown[]) => unknown;

/** Resolve an export lazily so a missing one fails the individual test, not the file. */
function exported(mod: unknown, name: string): Fn {
  const fn = (mod as Record<string, unknown>)[name];
  assert.equal(typeof fn, "function", `exports ${name}`);
  return fn as Fn;
}
const convert = (schema: unknown): Json =>
  exported(schemaMod, "convertGeminiSchemaToJsonSchema")(schema) as Json;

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

/** Every object key anywhere in `payload`. */
function keysOf(payload: unknown, out = new Set<string>()): Set<string> {
  if (Array.isArray(payload)) payload.forEach((item) => keysOf(item, out));
  else if (payload && typeof payload === "object") {
    for (const [key, value] of Object.entries(payload)) {
      out.add(key);
      keysOf(value, out);
    }
  }
  return out;
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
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
  return rec(
    translateChatRequestToGeminiCli({ ...structuredClone(body), model: "gemini-3-pro-preview" })
      .body
  );
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  return list(content)
    .map((part) => rec(part).text)
    .filter((text): text is string => typeof text === "string")
    .join("\n");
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

function geminiRequests(body: Json): Array<[string, Json]> {
  return [
    ["gemini", egress(FORMATS.GEMINI, "gemini-2.5-pro", body)],
    ["antigravity", rec(egress(FORMATS.ANTIGRAVITY, "gemini-3-pro-preview", body).request)],
    ["gemini-cli", rec(geminiCli(body).request)],
  ];
}

/** JSON schema embedded at the end of a format-guidance system message. */
function guidanceSchema(text: string): Json {
  const start = text.indexOf("\n{");
  assert.ok(start >= 0, `guidance carries a JSON schema: ${text}`);
  return JSON.parse(text.slice(start + 1)) as Json;
}

const openaiSystemText = (out: Json): string =>
  list(out.messages)
    .filter((m) => rec(m).role === "system")
    .map((m) => textOf(rec(m).content))
    .join("\n");

// ---------------------------------------------------------------------------
// R10-P2-1: convertGeminiSchemaToJsonSchema contract
// ---------------------------------------------------------------------------

test("R10-P2-1 helper is a zero-import leaf (<= 300 LOC) re-exported by geminiV1betaHints", () => {
  const source = fs.readFileSync(path.join(process.cwd(), HELPER_PATH), "utf8");
  assert.doesNotMatch(source, /^\s*import\s/m, "zero import statements");
  assert.doesNotMatch(source, /\brequire\(|\bimport\(/, "zero dynamic imports");
  assert.ok(source.split("\n").length <= 301, "<= 300 LOC");
  const fn = exported(schemaMod, "convertGeminiSchemaToJsonSchema");
  assert.equal(exported(hints, "convertGeminiSchemaToJsonSchema"), fn, "re-exported");
  assert.equal(hints.lowercaseGeminiSchemaTypes, fn, "legacy alias kept");
});

test("R10-P2-1 lowercases string / array types, drops TYPE_UNSPECIFIED, dedupes", () => {
  for (const [from, to] of [
    ["OBJECT", "object"],
    ["STRING", "string"],
    ["NUMBER", "number"],
    ["INTEGER", "integer"],
    ["BOOLEAN", "boolean"],
    ["ARRAY", "array"],
    ["NULL", "null"],
  ]) {
    assert.deepEqual(convert({ type: from }), { type: to }, from);
  }
  assert.deepEqual(convert({ type: "TYPE_UNSPECIFIED", description: "d" }), { description: "d" });
  assert.deepEqual(convert({ type: ["STRING", "TYPE_UNSPECIFIED", "string", "NULL"] }), {
    type: ["string", "null"],
  });
});

test("R10-P2-1 map containers keep every user property name verbatim", () => {
  const names = ["type", "nullable", "propertyOrdering", "enum", "example", "format", "minItems"];
  const schema = {
    type: "OBJECT",
    properties: Object.fromEntries(names.map((n) => [n, { type: "STRING", nullable: true }])),
    patternProperties: { "^x-": { type: "INTEGER", minimum: "2" } },
    $defs: { example: { type: "BOOLEAN", example: true } },
    definitions: { nullable: { type: "NUMBER" } },
    dependentSchemas: { format: { type: "OBJECT", propertyOrdering: ["a"] } },
  };
  const out = convert(schema);
  assert.deepEqual(Object.keys(out.properties), names, "property names preserved");
  for (const name of names) {
    assert.deepEqual(out.properties[name], { type: ["string", "null"] }, `properties.${name}`);
  }
  assert.deepEqual(out.patternProperties, { "^x-": { type: "integer", minimum: 2 } });
  assert.deepEqual(out.$defs, { example: { type: "boolean" } });
  assert.deepEqual(out.definitions, { nullable: { type: "number" } });
  assert.deepEqual(out.dependentSchemas, { format: { type: "object" } });
  assert.equal(out.type, "object");
});

test("R10-P2-1 schema-valued slots recurse; literal data keywords are never rewritten", () => {
  const out = convert({
    type: "ARRAY",
    items: { type: "STRING", nullable: true },
    prefixItems: [{ type: "INTEGER" }, { type: "NULL" }],
    contains: { type: "NUMBER" },
    not: { type: "BOOLEAN" },
    if: { type: "OBJECT" },
    then: { type: "STRING" },
    else: { type: "NUMBER" },
    unevaluatedItems: { type: "STRING" },
  });
  assert.deepEqual(out.items, { type: ["string", "null"] });
  assert.deepEqual(out.prefixItems, [{ type: "integer" }, { type: "null" }]);
  for (const [key, type] of [
    ["contains", "number"],
    ["not", "boolean"],
    ["if", "object"],
    ["then", "string"],
    ["else", "number"],
    ["unevaluatedItems", "string"],
  ]) {
    assert.deepEqual(out[key], { type }, key);
  }
  assert.deepEqual(convert({ type: "ARRAY", items: [{ type: "STRING" }] }).items, [
    { type: "string" },
  ]);

  const obj = convert({
    type: "OBJECT",
    additionalProperties: { type: "STRING", nullable: true },
    propertyNames: { type: "STRING", pattern: "^[a-z]+$" },
    unevaluatedProperties: false,
  });
  assert.deepEqual(obj.additionalProperties, { type: ["string", "null"] });
  assert.deepEqual(obj.propertyNames, { type: "string", pattern: "^[a-z]+$" });
  assert.equal(obj.unevaluatedProperties, false);
  assert.equal(convert({ type: "OBJECT", additionalProperties: true }).additionalProperties, true);

  const literal = {
    type: "OBJECT",
    enum: [{ type: "STRING", nullable: true }],
    const: { type: "OBJECT", propertyOrdering: ["a"] },
    default: { type: "INTEGER", example: 1 },
    examples: [{ type: "NUMBER", nullable: false }],
    required: ["nullable", "type"],
  };
  const lit = convert(structuredClone(literal));
  for (const key of ["enum", "const", "default", "examples", "required"]) {
    assert.deepEqual(lit[key], literal[key as keyof typeof literal], `${key} untouched`);
  }
});

test("R10-P2-1 nullable on typed / enum / const nodes becomes a valid null union", () => {
  assert.deepEqual(convert({ type: "STRING", nullable: true }), { type: ["string", "null"] });
  assert.deepEqual(convert({ type: ["STRING"], nullable: true }), { type: ["string", "null"] });
  assert.deepEqual(convert({ type: ["STRING", "NULL"], nullable: true }), {
    type: ["string", "null"],
  });
  assert.deepEqual(convert({ type: "NULL", nullable: true }), { type: "null" });
  assert.deepEqual(convert({ type: "STRING", nullable: false }), { type: "string" });

  const values = deepFreeze(["a", "b"]);
  assert.deepEqual(convert({ type: "STRING", enum: values, nullable: true }), {
    type: ["string", "null"],
    enum: ["a", "b", null],
  });
  assert.deepEqual(values, ["a", "b"], "caller enum array untouched");
  assert.deepEqual(convert({ type: "STRING", enum: ["a", null], nullable: true }), {
    type: ["string", "null"],
    enum: ["a", null],
  });
  assert.deepEqual(convert({ enum: ["x"], nullable: true }), { enum: ["x", null] });

  assert.deepEqual(convert({ const: null, nullable: true }), { const: null });
  assert.deepEqual(
    convert({ type: "STRING", const: "x", nullable: true, description: "d", title: "T" }),
    { anyOf: [{ type: "string", const: "x" }, { type: "null" }], description: "d", title: "T" }
  );
});

test("R10-P2-1 nullable on combinators / $ref / untyped nodes admits null", () => {
  assert.deepEqual(convert({ anyOf: [{ type: "STRING" }, { type: "INTEGER" }], nullable: true }), {
    anyOf: [{ type: "string" }, { type: "integer" }, { type: "null" }],
  });
  assert.deepEqual(convert({ oneOf: [{ type: "STRING" }, { type: "NULL" }], nullable: true }), {
    anyOf: [{ oneOf: [{ type: "string" }, { type: "null" }] }, { type: "null" }],
  });
  const typedCombinator = convert({
    type: "OBJECT",
    anyOf: [{ required: ["a"] }, { required: ["b"] }],
    nullable: true,
  });
  assert.deepEqual(list(typedCombinator.anyOf).slice(-1), [{ type: "null" }]);
  assert.deepEqual(typedCombinator.type, ["object", "null"], "type widened so null validates");

  assert.deepEqual(
    convert({ allOf: [{ type: "OBJECT" }], nullable: true, description: "d", default: null }),
    { anyOf: [{ allOf: [{ type: "object" }] }, { type: "null" }], description: "d", default: null }
  );
  assert.deepEqual(convert({ $ref: "#/$defs/Item", nullable: true }), {
    anyOf: [{ $ref: "#/$defs/Item" }, { type: "null" }],
  });
  assert.deepEqual(convert({ properties: { a: { type: "STRING" } }, nullable: true }), {
    anyOf: [{ properties: { a: { type: "string" } } }, { type: "null" }],
  });
  assert.deepEqual(convert({ nullable: true, description: "anything" }), {
    description: "anything",
  });
  assert.equal(
    JSON.stringify(convert({ $defs: { n: { nullable: true } } })).includes("nullable"),
    false
  );
});

test("R10-P2-1 strips Gemini-only keywords and coerces protobuf int64 numeric strings", () => {
  const out = convert({
    type: "OBJECT",
    propertyOrdering: ["a", "b"],
    example: { a: "x" },
    minProperties: "1",
    maxProperties: "4",
    properties: {
      a: { type: "STRING", format: "enum", enum: ["x"], enumDescriptions: ["the x"] },
      b: { type: "STRING", format: "date-time", minLength: "2", maxLength: "9" },
      c: { type: "ARRAY", items: { type: "STRING" }, minItems: "1", maxItems: "3" },
      d: { type: "NUMBER", minimum: "-1.5", maximum: "10", multipleOf: "0.5" },
      e: { type: "INTEGER", exclusiveMinimum: "0", exclusiveMaximum: "100", format: "int64" },
      f: { type: "STRING", format: "email", minLength: "abc" },
    },
  });
  assert.deepEqual(out, {
    type: "object",
    minProperties: 1,
    maxProperties: 4,
    properties: {
      a: { type: "string", enum: ["x"] },
      b: { type: "string", format: "date-time", minLength: 2, maxLength: 9 },
      c: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 3 },
      d: { type: "number", minimum: -1.5, maximum: 10, multipleOf: 0.5 },
      e: { type: "integer", exclusiveMinimum: 0, exclusiveMaximum: 100, format: "int64" },
      f: { type: "string", format: "email", minLength: "abc" },
    },
  });
});

test("R10-P2-1 converter is pure, total, and depth-guarded", () => {
  const input = deepFreeze({
    type: "OBJECT",
    nullable: true,
    properties: { a: { type: "STRING", nullable: true, enum: ["x"] } },
  });
  assert.doesNotThrow(() => convert(input), "frozen input never mutated");
  for (const value of [null, undefined, 1, "OBJECT", true]) {
    assert.deepEqual(convert(value), value);
  }
  let deep: Json = { type: "STRING" };
  for (let i = 0; i < 64; i++) deep = { type: "OBJECT", properties: { n: deep } };
  assert.doesNotThrow(() => JSON.stringify(convert(deep)));
  const cyclic: Json = { type: "OBJECT", properties: {} };
  cyclic.properties.self = cyclic;
  assert.doesNotThrow(() => convert(cyclic));
});

test("R10-P2-1 a nullable object root is never an OpenAI object root", () => {
  assert.equal(hints.isOpenAIObjectRootJsonSchema({ type: "object", nullable: true }), false);
  assert.equal(hints.isOpenAIObjectRootJsonSchema({ type: "object", nullable: false }), true);
  assert.equal(hints.isOpenAIObjectRootJsonSchema({ type: "object" }), true);
});

// ---------------------------------------------------------------------------
// R10-P2-1: ingress → egress
// ---------------------------------------------------------------------------

const USER_TEXT = "Describe the item";
const NULLABLE_RESPONSE_SCHEMA = {
  type: "OBJECT",
  nullable: true,
  properties: {
    a: { type: "STRING", nullable: true },
    n: { type: "INTEGER", format: "int32", minimum: "1" },
  },
  required: ["a"],
  propertyOrdering: ["a", "n"],
};
const NULLABLE_RESPONSE_PORTABLE = {
  type: ["object", "null"],
  properties: {
    a: { type: ["string", "null"] },
    n: { type: "integer", format: "int32", minimum: 1 },
  },
  required: ["a"],
};

const formatBody = (generationConfig: Json): Json => ({
  contents: [{ role: "user", parts: [{ text: USER_TEXT }] }],
  generationConfig,
});

const NULLABLE_CASES: Array<{ name: string; gc: Json; portable: Json }> = [
  {
    name: "nullable OBJECT responseSchema",
    gc: { responseMimeType: "application/json", responseSchema: NULLABLE_RESPONSE_SCHEMA },
    portable: NULLABLE_RESPONSE_PORTABLE,
  },
  {
    name: "nullable object responseJsonSchema",
    gc: {
      responseMimeType: "application/json",
      responseJsonSchema: { type: "object", nullable: true, properties: { a: { type: "string" } } },
    },
    portable: { type: ["object", "null"], properties: { a: { type: "string" } } },
  },
];

for (const c of NULLABLE_CASES) {
  test(`R10-P2-1 ${c.name}: guidance with valid JSON Schema on non-Gemini, verbatim on Gemini`, () => {
    const body = ingress(formatBody(c.gc));
    assert.equal(body.response_format, undefined, "nullable root → no portable response_format");
    assert.deepEqual(body._omnirouteGeminiResponseFormat, c.gc, "verbatim hint");

    const outputs = nonGeminiOutputs(body);
    for (const [target, out] of outputs) {
      assert.deepEqual(findLeakedInternalKeys(out), [], `${target}: leaked internal keys`);
      assert.equal(out.response_format, undefined, `${target}: response_format`);
      assert.equal(rec(out.text).format, undefined, `${target}: text.format`);
      const text = JSON.stringify(out);
      assert.match(text, /\\"null\\"/, `${target}: guidance admits null`);
      assert.doesNotMatch(text, /nullable|propertyOrdering/, `${target}: no OpenAPI keyword`);
    }
    const openai = rec(outputs[0][1]);
    assert.deepEqual(guidanceSchema(openaiSystemText(openai)), c.portable, "exact portable schema");

    for (const [target, request] of geminiRequests(body)) {
      const gc = rec(request.generationConfig);
      for (const key of ["responseSchema", "responseJsonSchema"]) {
        if (c.gc[key] !== undefined) {
          assert.deepEqual(gc[key], c.gc[key], `${target}: verbatim ${key}`);
        }
      }
      const texts =
        JSON.stringify(request.contents ?? []) + JSON.stringify(request.systemInstruction ?? "");
      assert.doesNotMatch(texts, /JSON schema/i, `${target}: zero injected guidance`);
    }
  });
}

test("R10-P2-1 nested nullable fields in an OBJECT root keep a portable json_schema", () => {
  const gc = {
    responseMimeType: "application/json",
    responseSchema: {
      type: "OBJECT",
      properties: {
        type: { type: "STRING", nullable: true, enum: ["A", "B"] },
        nullable: { type: "BOOLEAN" },
        tags: { type: "ARRAY", items: { type: "STRING" }, maxItems: "5" },
      },
      required: ["type", "nullable"],
      propertyOrdering: ["type", "nullable", "tags"],
    },
  };
  const schema = {
    type: "object",
    properties: {
      type: { type: ["string", "null"], enum: ["A", "B", null] },
      nullable: { type: "boolean" },
      tags: { type: "array", items: { type: "string" }, maxItems: 5 },
    },
    required: ["type", "nullable"],
  };
  const body = ingress(formatBody(gc));
  const expected = { type: "json_schema", json_schema: { name: "response", schema } };
  assert.deepEqual(body.response_format, expected);
  const openai = egress(FORMATS.OPENAI, "gpt-4o", body);
  assert.deepEqual(openai.response_format, expected);
  assert.equal(openaiSystemText(openai), "", "no fallback guidance");
  for (const [target, request] of geminiRequests(body)) {
    assert.deepEqual(rec(request.generationConfig).responseSchema, gc.responseSchema, target);
  }
});

const TOOL_PARAMS = {
  type: "OBJECT",
  properties: {
    q: { type: "STRING", nullable: true },
    type: { type: "STRING", enum: ["A", "B"] },
    limit: { type: "INTEGER", minimum: "1", maximum: "50" },
  },
  required: ["type"],
  propertyOrdering: ["q", "type", "limit"],
};

test("R10-P2-1 tool parameters reach non-Gemini targets as portable JSON Schema", () => {
  const body = ingress({
    contents: [{ role: "user", parts: [{ text: "search" }] }],
    tools: [{ functionDeclarations: [{ name: "search", parameters: TOOL_PARAMS }] }],
  });
  const params = rec(rec(list(body.tools)[0]).function).parameters;
  assert.deepEqual(params, {
    type: "object",
    properties: {
      q: { type: ["string", "null"] },
      type: { type: "string", enum: ["A", "B"] },
      limit: { type: "integer", minimum: 1, maximum: 50 },
    },
    required: ["type"],
  });
  for (const [target, out] of nonGeminiOutputs(body)) {
    const keys = keysOf(out.tools ?? out);
    assert.ok(!keys.has("nullable") && !keys.has("propertyOrdering"), `${target}: no OpenAPI keys`);
    assert.doesNotMatch(JSON.stringify(out), /"(OBJECT|STRING|INTEGER)"/, `${target}: lowercase`);
  }
  for (const [target, request] of geminiRequests(body)) {
    const decl = rec(list(rec(list(request.tools)[0]).functionDeclarations)[0]);
    assert.equal(decl.name, "search", `${target}: declaration kept`);
    const schema = rec(decl.parameters ?? decl.parametersJsonSchema);
    assert.ok(rec(schema.properties).q && rec(schema.properties).type, `${target}: properties`);
  }
});

test("R10-P2-1 tool parametersJsonSchema stays untouched at ingress", () => {
  const parametersJsonSchema = { type: "object", properties: { q: { type: ["string", "null"] } } };
  const body = ingress({
    contents: [{ role: "user", parts: [{ text: "search" }] }],
    tools: [{ functionDeclarations: [{ name: "search", parametersJsonSchema }] }],
  });
  assert.deepEqual(rec(rec(list(body.tools)[0]).function).parameters, parametersJsonSchema);
});

// ---------------------------------------------------------------------------
// R10-P2-2: restricted / disabled tools and tool history
// ---------------------------------------------------------------------------

const DECLARED = ["old_tool", "new_tool"];
const OLD_RESULT = "old result 42";
const NEW_RESULT = "new result 7";

/** Native body whose history called and answered both declared tools. */
function historyBody(functionCallingConfig?: Json): Json {
  return {
    contents: [
      { role: "user", parts: [{ text: "start" }] },
      { role: "model", parts: [{ functionCall: { name: "old_tool", args: { q: "a" } } }] },
      {
        role: "user",
        parts: [{ functionResponse: { name: "old_tool", response: { value: OLD_RESULT } } }],
      },
      { role: "model", parts: [{ functionCall: { name: "new_tool", args: { q: "b" } } }] },
      {
        role: "user",
        parts: [{ functionResponse: { name: "new_tool", response: { value: NEW_RESULT } } }],
      },
      { role: "user", parts: [{ text: "continue" }] },
    ],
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

const EMPTY_ALLOWLIST = { mode: "ANY", allowedFunctionNames: ["missing_tool"] };
const NONE_MODE = { mode: "NONE" };
const PARTIAL_ALLOWLIST = { mode: "AUTO", allowedFunctionNames: ["new_tool"] };

const kiroToolSpecs = (out: Json): unknown[] =>
  collect(out, (n) => !!n.toolSpecification).map((n) => rec(n.toolSpecification).name);
const kiroToolUses = (out: Json): Json[] =>
  collect(out, (n) => Array.isArray(n.toolUses)).flatMap((n) => list(n.toolUses).map(rec));
const kiroToolResults = (out: Json): Json[] =>
  collect(out, (n) => Array.isArray(n.toolResults)).flatMap((n) => list(n.toolResults).map(rec));
const claudeBlocks = (out: Json, type: string): Json[] =>
  list(out.messages).flatMap((m) =>
    list(rec(m).content)
      .map(rec)
      .filter((b) => b.type === type)
  );

test("R10-P2-2 hint helpers: disabled flag, tool_choice none, allowlist set", () => {
  assert.equal(hints.GEMINI_TOOLS_DISABLED_HINT, "_omnirouteGeminiToolsDisabledByAllowlist");
  const disabled = ingress(historyBody(EMPTY_ALLOWLIST));
  const applied = hints.applyGeminiToolAllowlistForNonGemini(disabled) as Json;
  assert.equal(applied._omnirouteGeminiToolsDisabledByAllowlist, true, "flag set");
  assert.ok(!("tools" in applied) && !("tool_choice" in applied), "tools + tool_choice dropped");
  assert.equal(disabled._omnirouteGeminiToolsDisabledByAllowlist, undefined, "caller untouched");

  const isDisabled = exported(hints, "isToolsDisabledByGeminiPolicy");
  assert.equal(isDisabled(applied), true);
  assert.equal(isDisabled(disabled), false);
  assert.equal(isDisabled(null), false);
  const stripped = { ...applied };
  hints.deleteGeminiV1betaHints(stripped);
  assert.deepEqual(findLeakedInternalKeys(stripped), [], "prefix strip removes the flag");

  const isNone = exported(hints, "isToolChoiceNone");
  assert.equal(isNone({ tool_choice: "none" }), true);
  assert.equal(isNone({ tool_choice: { type: "none" } }), true);
  assert.equal(
    isNone({ _omnirouteGeminiToolConfig: { functionCallingConfig: { mode: "none" } } }),
    true
  );
  assert.equal(isNone(ingress(historyBody(NONE_MODE))), true);
  assert.equal(isNone({ tool_choice: "auto" }), false);
  assert.equal(isNone({}), false);

  const allowedNames = exported(hints, "getGeminiAllowedToolNames");
  assert.deepEqual(allowedNames(ingress(historyBody(PARTIAL_ALLOWLIST))), new Set(["new_tool"]));
  assert.equal(allowedNames(ingress(historyBody(NONE_MODE))), null);
  assert.equal(allowedNames(ingress(historyBody({ mode: "ANY" }))), null);
  assert.equal(allowedNames({}), null);
});

function assertKiroFlattened(out: Json, label: string): void {
  assert.deepEqual(kiroToolSpecs(out), [], `${label}: zero toolSpecifications`);
  assert.deepEqual(kiroToolUses(out), [], `${label}: zero toolUses`);
  assert.deepEqual(kiroToolResults(out), [], `${label}: zero toolResults`);
  assert.deepEqual(findLeakedInternalKeys(out), [], `${label}: leaked internal keys`);
  const text = JSON.stringify(out);
  for (const needle of ["old_tool", "new_tool", OLD_RESULT, NEW_RESULT, "continue"]) {
    assert.ok(text.includes(needle), `${label}: history keeps ${needle} as text`);
  }
}

test("R10-P2-2 (a) empty allowlist: Kiro gets no tools and flattened history", () => {
  const body = ingress(historyBody(EMPTY_ALLOWLIST));
  assertKiroFlattened(egress(FORMATS.KIRO, "claude-sonnet-4-5", body), "kiro/routed");
  assertKiroFlattened(
    buildKiroPayload("claude-sonnet-4-5", structuredClone(body), false, null) as Json,
    "kiro/direct"
  );
});

test("R10-P2-2 (a) empty allowlist: Claude gets no tool_use / tool_result without tools", () => {
  const body = ingress(historyBody(EMPTY_ALLOWLIST));
  const snapshot = structuredClone(body);
  for (const [label, out] of [
    ["claude", egress(FORMATS.CLAUDE, "claude-sonnet-4-5", body)],
    ["claude-direct", openaiToClaudeRequest("claude-sonnet-4-5", body, false) as Json],
    ["claude-ag", openaiToClaudeRequestForAntigravity("claude-sonnet-4-5", body, false) as Json],
  ] as Array<[string, Json]>) {
    assert.ok(!("tools" in out) && !("tool_choice" in out), `${label}: no tools / tool_choice`);
    assert.deepEqual(claudeBlocks(out, "tool_use"), [], `${label}: zero tool_use`);
    assert.deepEqual(claudeBlocks(out, "tool_result"), [], `${label}: zero tool_result`);
    assert.deepEqual(findLeakedInternalKeys(out), [], `${label}: leaked internal keys`);
    const text = JSON.stringify(out.messages);
    for (const needle of ["old_tool", OLD_RESULT, NEW_RESULT, "continue"]) {
      assert.ok(text.includes(needle), `${label}: keeps ${needle} as text`);
    }
  }
  assert.deepEqual(body, snapshot, "caller body untouched");
});

test("R10-P2-2 (a) empty allowlist: every other non-Gemini target stays leak-free", () => {
  for (const [target, out] of nonGeminiOutputs(ingress(historyBody(EMPTY_ALLOWLIST)))) {
    assert.deepEqual(findLeakedInternalKeys(out), [], `${target}: leaked internal keys`);
    assert.equal(list(out.tools).length, 0, `${target}: zero callable tools`);
  }
});

test("R10-P2-2 (b) mode NONE: Kiro cannot call tools and gets no orphaned history", () => {
  const body = ingress(historyBody(NONE_MODE));
  assert.equal(body.tool_choice, "none");
  assertKiroFlattened(egress(FORMATS.KIRO, "claude-sonnet-4-5", body), "kiro/NONE");

  // Plain OpenAI `tool_choice: "none"` (no Gemini hint) behaves the same on Kiro.
  const plain = {
    messages: [
      { role: "user", content: "start" },
      {
        role: "assistant",
        content: "",
        tool_calls: [
          { id: "c1", type: "function", function: { name: "old_tool", arguments: "{}" } },
        ],
      },
      { role: "tool", tool_call_id: "c1", content: OLD_RESULT },
      { role: "user", content: "continue" },
    ],
    tools: [{ type: "function", function: { name: "old_tool", parameters: { type: "object" } } }],
    tool_choice: "none",
  };
  const kiro = buildKiroPayload("claude-sonnet-4-5", plain, false, null) as Json;
  assert.deepEqual(kiroToolSpecs(kiro), [], "plain none: zero toolSpecifications");
  assert.deepEqual(kiroToolUses(kiro), [], "plain none: zero toolUses");
  assert.deepEqual(kiroToolResults(kiro), [], "plain none: zero toolResults");
  assert.ok(JSON.stringify(kiro).includes(OLD_RESULT), "plain none: result kept as text");
});

test("R10-P2-2 (b) mode NONE stays native on Claude (tools + tool_choice none + blocks)", () => {
  const out = egress(FORMATS.CLAUDE, "claude-sonnet-4-5", ingress(historyBody(NONE_MODE)));
  assert.deepEqual(
    list(out.tools).map((t) => rec(t).name),
    DECLARED.map((name) => `proxy_${name}`)
  );
  assert.deepEqual(out.tool_choice, { type: "none" });
  assert.equal(claudeBlocks(out, "tool_use").length, 2, "tool_use blocks kept");
  assert.equal(claudeBlocks(out, "tool_result").length, 2, "tool_result blocks kept");
  assert.deepEqual(findLeakedInternalKeys(out), []);
});

test("R10-P2-2 (c) partial allowlist: Kiro neutralizes only excluded history", () => {
  const body = ingress(historyBody(PARTIAL_ALLOWLIST));
  const newCall = list(body.messages)
    .map(rec)
    .flatMap((m) => list(m.tool_calls).map(rec))
    .find((tc) => rec(tc.function).name === "new_tool");
  assert.ok(newCall?.id, "ingress assigns the new_tool call an id");

  for (const [label, out] of [
    ["routed", egress(FORMATS.KIRO, "claude-sonnet-4-5", body)],
    ["direct", buildKiroPayload("claude-sonnet-4-5", structuredClone(body), false, null) as Json],
  ] as Array<[string, Json]>) {
    assert.deepEqual(kiroToolSpecs(out), ["new_tool"], `${label}: only new_tool declared`);
    const uses = kiroToolUses(out);
    assert.deepEqual(
      uses.map((u) => u.name),
      ["new_tool"],
      `${label}: only new_tool toolUses stay structured`
    );
    assert.equal(uses[0].toolUseId, newCall.id, `${label}: new_tool keeps its id`);
    const results = kiroToolResults(out);
    assert.deepEqual(
      results.map((r) => r.toolUseId),
      [newCall.id],
      `${label}: only new_tool result structured`
    );
    assert.match(JSON.stringify(results), new RegExp(NEW_RESULT));
    const text = JSON.stringify(out);
    assert.ok(text.includes("old_tool"), `${label}: old_tool call kept as text`);
    assert.ok(text.includes(OLD_RESULT), `${label}: old_tool result kept as text`);
    assert.deepEqual(findLeakedInternalKeys(out), [], `${label}: leaked internal keys`);
  }
});

test("R10-P2-2 (c) neutralizeExcludedToolHistory handles OpenAI and Anthropic shapes", () => {
  const neutralize = exported(kiroHelpers, "neutralizeExcludedToolHistory");
  const messages = deepFreeze([
    {
      role: "assistant",
      content: "checking",
      tool_calls: [
        { id: "o1", type: "function", function: { name: "old_tool", arguments: "{}" } },
        { id: "n1", type: "function", function: { name: "new_tool", arguments: "{}" } },
      ],
    },
    { role: "tool", tool_call_id: "o1", content: OLD_RESULT },
    { role: "tool", tool_call_id: "n1", content: NEW_RESULT },
    {
      role: "assistant",
      content: [
        { type: "text", text: "again" },
        { type: "tool_use", id: "o2", name: "old_tool", input: {} },
        { type: "tool_use", id: "n2", name: "new_tool", input: {} },
      ],
    },
    {
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: "o2", content: "old block result" },
        { type: "tool_result", tool_use_id: "n2", content: "new block result" },
      ],
    },
  ]);
  const out = neutralize(messages, new Set(["new_tool"])) as Json[];
  const calls = out.flatMap((m) => list(m.tool_calls).map(rec));
  assert.deepEqual(
    calls.map((c) => c.id),
    ["n1"],
    "only allowed tool_calls stay structured"
  );
  const blocks = out.flatMap((m) => list(m.content).map(rec));
  assert.deepEqual(
    blocks.filter((b) => b.type === "tool_use").map((b) => b.id),
    ["n2"]
  );
  assert.deepEqual(
    blocks.filter((b) => b.type === "tool_result").map((b) => b.tool_use_id),
    ["n2"]
  );
  const toolTurns = out.filter((m) => m.role === "tool").map((m) => m.tool_call_id);
  assert.deepEqual(toolTurns, ["n1"], "only allowed tool results keep role tool");
  const text = JSON.stringify(out);
  for (const needle of ["old_tool", OLD_RESULT, "old block result", "checking", "again"]) {
    assert.ok(text.includes(needle), `keeps ${needle} as text`);
  }
});

test("R10-P2-2 (d) control: ordinary history without tools still synthesizes on Kiro", () => {
  const body = {
    messages: [
      { role: "user", content: "start" },
      {
        role: "assistant",
        content: "",
        tool_calls: [{ id: "c1", type: "function", function: { name: "lookup", arguments: "{}" } }],
      },
      { role: "tool", tool_call_id: "c1", content: "found" },
      { role: "user", content: "continue" },
    ],
  };
  const kiro = buildKiroPayload("claude-sonnet-4-5", structuredClone(body), false, null) as Json;
  assert.deepEqual(kiroToolSpecs(kiro), ["lookup"], "synthesized history schema");
  assert.deepEqual(
    kiroToolUses(kiro).map((u) => u.toolUseId),
    ["c1"]
  );
  assert.deepEqual(
    kiroToolResults(kiro).map((r) => r.toolUseId),
    ["c1"]
  );
  const claude = openaiToClaudeRequest("claude-sonnet-4-5", structuredClone(body), false) as Json;
  assert.equal(claudeBlocks(claude, "tool_use").length, 1, "claude keeps tool_use");
  assert.equal(claudeBlocks(claude, "tool_result").length, 1, "claude keeps tool_result");
});

test("R10-P2-2 Gemini family keeps every declaration and the native toolConfig", () => {
  for (const fcc of [EMPTY_ALLOWLIST, NONE_MODE, PARTIAL_ALLOWLIST]) {
    const body = ingress(historyBody(fcc));
    for (const [target, request] of geminiRequests(body)) {
      const declared = list(rec(list(request.tools)[0]).functionDeclarations).map(
        (d) => rec(d).name
      );
      assert.deepEqual(declared, DECLARED, `${target}/${fcc.mode}: every declaration kept`);
      assert.deepEqual(
        rec(request.toolConfig).functionCallingConfig,
        fcc,
        `${target}/${fcc.mode}: native toolConfig kept`
      );
      assert.deepEqual(findLeakedInternalKeys(request), [], `${target}: leaked internal keys`);
    }
  }
});

test("R10-P2-2 non-Gemini translators never mutate the caller's body", () => {
  for (const fcc of [EMPTY_ALLOWLIST, NONE_MODE, PARTIAL_ALLOWLIST]) {
    const body = ingress(historyBody(fcc));
    const snapshot = structuredClone(body);
    const messages = body.messages;
    nonGeminiOutputs(body);
    buildKiroPayload("claude-sonnet-4-5", body, false, null);
    openaiToClaudeRequest("claude-sonnet-4-5", body, false);
    assert.deepEqual(body, snapshot, `${fcc.mode}: caller body untouched`);
    assert.equal(body.messages, messages, `${fcc.mode}: caller messages array kept`);
  }
});

// ---------------------------------------------------------------------------
// R10 hardening: null enum values, already-nullable branches, undeclared allowlist names
// ---------------------------------------------------------------------------

test("R10 hardening: a nullable enum never reaches Gemini as the literal string null", () => {
  const status = { type: "STRING", enum: ["ok", "err"], nullable: true };
  const body = ingress({
    contents: [{ role: "user", parts: [{ text: "go" }] }],
    tools: [
      {
        functionDeclarations: [
          { name: "report", parameters: { type: "OBJECT", properties: { status } } },
        ],
      },
    ],
  });
  for (const [target, request] of geminiRequests(body)) {
    const decl = rec(list(rec(list(request.tools)[0]).functionDeclarations)[0]);
    const schema = rec(decl.parameters ?? decl.parametersJsonSchema);
    const values = list(rec(rec(schema.properties).status).enum);
    assert.ok(!values.includes("null"), `${target}: no "null" string in enum`);
    assert.deepEqual(
      values.filter((v) => typeof v === "string"),
      ["ok", "err"],
      target
    );
  }

  const clean = (schema: unknown, preserve = false): Json =>
    cleanJSONSchemaForAntigravity(schema, { preserveNullable: preserve }) as Json;
  const nullableEnum = deepFreeze({ type: ["string", "null"], enum: ["ok", "err", null] });
  assert.deepEqual(clean(nullableEnum), { type: "string", enum: ["ok", "err"] });
  assert.deepEqual(clean(nullableEnum, true), {
    type: "string",
    enum: ["ok", "err"],
    nullable: true,
  });
  assert.deepEqual(clean({ enum: ["a", null] }, true), {
    type: "string",
    enum: ["a"],
    nullable: true,
  });
  assert.deepEqual(clean({ enum: [null] }), {}, "an all-null enum is dropped, not stringified");
  assert.deepEqual(clean({ const: null }, true), { nullable: true });
});

test("R10 hardening: nullable oneOf never gains a second null branch; not / dual wrap", () => {
  assert.deepEqual(
    convert({ oneOf: [{ type: "STRING", nullable: true }, { type: "INTEGER" }], nullable: true }),
    { anyOf: [{ oneOf: [{ type: ["string", "null"] }, { type: "integer" }] }, { type: "null" }] }
  );
  for (const branch of [{ const: null }, { enum: ["a", null] }, { type: ["STRING", "NULL"] }]) {
    const out = convert({ oneOf: [branch, { type: "INTEGER" }], nullable: true });
    const inner = rec(list(out.anyOf)[0]);
    assert.equal(list(inner.oneOf).length, 2, `${JSON.stringify(branch)}: oneOf kept as-is`);
  }
  assert.deepEqual(convert({ type: "STRING", not: { type: "NULL" }, nullable: true }), {
    anyOf: [{ type: "string", not: { type: "null" } }, { type: "null" }],
  });
  assert.deepEqual(
    convert({
      anyOf: [{ type: "STRING" }],
      oneOf: [{ minLength: "1" }],
      nullable: true,
      description: "d",
    }),
    {
      anyOf: [{ anyOf: [{ type: "string" }], oneOf: [{ minLength: 1 }] }, { type: "null" }],
      description: "d",
    }
  );
});

test("R10 hardening: an allowlisted but undeclared tool's history is flattened on Kiro", () => {
  const native = historyBody({ mode: "AUTO", allowedFunctionNames: ["new_tool", "old_tool"] });
  const decls = rec(list(native.tools)[0]);
  decls.functionDeclarations = list(decls.functionDeclarations).filter(
    (d) => rec(d).name === "new_tool"
  );
  const body = ingress(native);
  for (const [label, out] of [
    ["routed", egress(FORMATS.KIRO, "claude-sonnet-4-5", body)],
    ["direct", buildKiroPayload("claude-sonnet-4-5", structuredClone(body), false, null) as Json],
  ] as Array<[string, Json]>) {
    assert.deepEqual(kiroToolSpecs(out), ["new_tool"], `${label}: only new_tool declared`);
    assert.deepEqual(
      kiroToolUses(out).map((u) => u.name),
      ["new_tool"],
      `${label}: undeclared old_tool call is not a structured toolUse`
    );
    assert.equal(kiroToolResults(out).length, 1, `${label}: only new_tool result structured`);
    const text = JSON.stringify(out);
    assert.ok(text.includes("old_tool") && text.includes(OLD_RESULT), `${label}: kept as text`);
  }
});
