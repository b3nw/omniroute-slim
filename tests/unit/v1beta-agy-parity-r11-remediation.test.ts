// /v1beta (agy / @google/genai) parity — Round 11 review remediation regressions:
//   - R11-P2-1: a native `thinkingLevel` is validated against the resolved target's
//     supported thinking efforts before it is forwarded. The vocabulary comes from an
//     explicit provider's resolved capabilities, else from any Gemini-family registry
//     entry (format gemini / antigravity / gemini-cli, discovered dynamically), else
//     from a Gemini 3 / 4 family fallback, so Gemini 4 and `-latest` targets clamp
//     MINIMAL up to LOW, XHIGH / MAX down to the ceiling, and non-contiguous
//     vocabularies land on a supported tier — on direct Gemini, Antigravity and
//     gemini-cli alike, preserving key name, `THINKING_LEVEL_` prefix and letter case.
//   - R11-P2-2: user-keyed schema maps keep a property / definition literally named
//     `__proto__` as an own enumerable data property (never the prototype setter) in
//     the portable converter, the Kiro tool-schema sanitizer and the Antigravity
//     `allOf` merge.
//   - R11-P2-3: a nullable `oneOf` is always wrapped in an outer `anyOf` with a null
//     alternative instead of gaining a `{ type: "null" }` branch, so `null` never
//     matches two `oneOf` branches; `$defs` and annotations stay on the outer node.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-v1beta-agy-r11-"));

const { convertGeminiToInternal } =
  await import("../../src/app/api/v1beta/models/[...path]/convertGeminiToInternal.ts");
const { translateChatRequestToGeminiCli, handleReasoningParameters } =
  await import("../../open-sse/translator/request/geminiCli.ts");
const { openaiToGeminiRequest, openaiToAntigravityRequest } =
  await import("../../open-sse/translator/request/openai-to-gemini.ts");
const { translateRequest } = await import("../../open-sse/translator/index.ts");
const { FORMATS } = await import("../../open-sse/translator/formats.ts");
const { readGeminiCliThinkingHint } =
  await import("../../open-sse/translator/request/geminiCli/v1betaParity.ts");
const { resolveV1betaThinkingConfig } =
  await import("../../open-sse/translator/request/openai-to-gemini/v1betaParity.ts");
const thinking = await import("../../open-sse/translator/helpers/geminiThinkingAdaptation.ts");
const { convertGeminiSchemaToJsonSchema } =
  await import("../../open-sse/translator/helpers/geminiSchemaToJsonSchema.ts");
const { isOpenAIObjectRootJsonSchema } =
  await import("../../open-sse/translator/helpers/geminiV1betaHints.ts");
const { normalizeKiroToolSchema } =
  await import("../../open-sse/translator/request/openai-to-kiro/messageHelpers.ts");
const { buildKiroPayload } = await import("../../open-sse/translator/request/openai-to-kiro.ts");
const { cleanJSONSchemaForAntigravity } =
  await import("../../open-sse/translator/helpers/geminiHelper.ts");

// Loosely-typed view of translated payloads for deep assertions.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>;

const { adaptGeminiThinkingHint, clampThinkingConfigLevelIfUnsupported } = thinking;
const convert = (schema: unknown): Json => convertGeminiSchemaToJsonSchema(schema) as Json;

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

const rec = (value: unknown): Json =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Json) : {};
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const hasOwn = (value: unknown, key: string): boolean =>
  Object.prototype.hasOwnProperty.call(value, key);

/** Every nested object in `payload` matching `predicate` (depth-first). */
function collect(payload: unknown, predicate: (node: Json) => boolean, out: Json[] = []): Json[] {
  if (Array.isArray(payload)) payload.forEach((item) => collect(item, predicate, out));
  else if (payload && typeof payload === "object") {
    if (predicate(payload as Json)) out.push(payload as Json);
    for (const value of Object.values(payload)) collect(value, predicate, out);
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

// ---------------------------------------------------------------------------
// R11-P2-1: registry-driven thinkingLevel clamping
// ---------------------------------------------------------------------------

/** Targets that reject MINIMAL (registry or Gemini 3 / 4 family vocabulary). */
const NO_MINIMAL_TARGETS = [
  "gemini-4-carbon",
  "gemini-4-argon",
  "gemini-4-hydrogen",
  "gemini-flash-latest",
  "gemini-pro-latest",
  "gemini-3.8-flash",
  "gemini-3.1-pro",
];

/** Provider-prefixed / effort-suffixed spellings of no-MINIMAL targets. */
const PREFIXED_NO_MINIMAL_TARGETS = [
  "antigravity/gemini-4-carbon",
  "gemini/gemini-4-argon",
  "models/gemini-flash-latest",
  "gemini-4-argon-high",
  "gemini-cli/gemini-3.8-flash:thinking",
];

/** Targets whose vocabulary tops out at "high". */
const HIGH_CAPPED_TARGETS = [
  "gemini-4-carbon",
  "gemini-4-argon",
  "gemini-flash-latest",
  "gemini-pro-latest",
  "gemini-3.8-flash",
];

/** Targets that accept MINIMAL natively (controls). */
const MINIMAL_TARGETS = [
  "gemini-3.6-flash",
  "gemini-3.5-flash",
  "gemini-3.5-flash-lite",
  "gemini-3.1-flash-lite",
  "gemini-3-flash-preview",
  "gemini-3.1-flash-image",
  "gemini-flash-lite-latest",
];

const MINIMAL_SPELLINGS: Array<[string, string]> = [
  ["MINIMAL", "LOW"],
  ["minimal", "low"],
  ["THINKING_LEVEL_MINIMAL", "THINKING_LEVEL_LOW"],
  ["thinking_level_minimal", "thinking_level_low"],
];

const XHIGH_SPELLINGS: Array<[string, string]> = [
  ["XHIGH", "HIGH"],
  ["xhigh", "high"],
  ["MAX", "HIGH"],
  ["THINKING_LEVEL_XHIGH", "THINKING_LEVEL_HIGH"],
];

const clamp = (config: Json, model: string): Json =>
  clampThinkingConfigLevelIfUnsupported(config, model) as Json;
const adapt = (model: string, hint: Json): Json | null =>
  adaptGeminiThinkingHint(model, hint as never) as Json | null;

/** Assert both key spellings of `level` clamp to `expected` (input never mutated). */
function assertClamp(model: string, level: string, expected: string): void {
  for (const key of ["thinkingLevel", "thinking_level"]) {
    const input = deepFreeze({ [key]: level, includeThoughts: true });
    const out = clamp(input, model);
    assert.deepEqual(out, { [key]: expected, includeThoughts: true }, `${model} ${key}=${level}`);
    if (expected === level) assert.equal(out, input, `${model} ${key}=${level}: same reference`);
    else assert.notEqual(out, input, `${model} ${key}=${level}: a fresh copy`);
  }
  assert.deepEqual(
    adapt(model, { thinkingLevel: level }),
    { thinkingLevel: expected, includeThoughts: true },
    `${model} adaptGeminiThinkingHint(${level})`
  );
}

test("R11-P2-1 MINIMAL clamps up to LOW on Gemini 4, -latest and newer Gemini 3 targets", () => {
  for (const model of [...NO_MINIMAL_TARGETS, ...PREFIXED_NO_MINIMAL_TARGETS]) {
    for (const [level, expected] of MINIMAL_SPELLINGS) assertClamp(model, level, expected);
  }
});

test("R11-P2-1 both keys clamp together in one fresh copy; none / off clamp to the floor", () => {
  const input = deepFreeze({ thinkingLevel: "MINIMAL", thinking_level: "xhigh", other: 1 });
  assert.deepEqual(clamp(input, "gemini-4-carbon"), {
    thinkingLevel: "LOW",
    thinking_level: "high",
    other: 1,
  });
  assertClamp("gemini-4-carbon", "NONE", "LOW");
  assertClamp("gemini-4-argon", "off", "low");
  assertClamp("gemini-3.1-flash-image", "NONE", "MINIMAL");
  assertClamp("gemini-3.5-flash", "THINKING_LEVEL_NONE", "THINKING_LEVEL_MINIMAL");
  assert.deepEqual(clamp({ thinkingLevel: " minimal " }, "gemini-4-carbon"), {
    thinkingLevel: "low",
  });
});

test("R11-P2-1 XHIGH / MAX clamp down to HIGH on high-capped targets; hydrogen keeps XHIGH", () => {
  for (const model of HIGH_CAPPED_TARGETS) {
    for (const [level, expected] of XHIGH_SPELLINGS) assertClamp(model, level, expected);
  }
  for (const level of ["XHIGH", "xhigh", "THINKING_LEVEL_XHIGH", "HIGH", "medium", "LOW"]) {
    assertClamp("gemini-4-hydrogen", level, level);
  }
  assertClamp("gemini-4-hydrogen", "MAX", "XHIGH");
  assertClamp("gemini-4-hydrogen", "thinking_level_max", "thinking_level_xhigh");
  assertClamp("antigravity/gemini-4-hydrogen", "max", "xhigh");
});

test("R11-P2-1 non-contiguous vocabularies land on a supported tier", () => {
  // gemini-3-pro-image accepts only low / high.
  assertClamp("gemini-3-pro-image", "MINIMAL", "LOW");
  assertClamp("gemini-3-pro-image", "MEDIUM", "HIGH");
  assertClamp("gemini-3-pro-image", "medium", "high");
  assertClamp("gemini-3-pro-image", "LOW", "LOW");
  assertClamp("gemini-3-pro-image", "HIGH", "HIGH");
  assertClamp("gemini-3-pro-image", "XHIGH", "HIGH");
  // gemini-3.1-flash-image accepts only minimal / high.
  for (const model of ["gemini-3.1-flash-image", "gemini-3.1-flash-lite-image"]) {
    assertClamp(model, "MINIMAL", "MINIMAL");
    assertClamp(model, "HIGH", "HIGH");
    assertClamp(model, "LOW", "HIGH");
    assertClamp(model, "MEDIUM", "HIGH");
    assertClamp(model, "THINKING_LEVEL_LOW", "THINKING_LEVEL_HIGH");
  }
});

test("R11-P2-1 controls: MINIMAL-capable targets, non-Gemini models and unknown tokens pass", () => {
  for (const model of MINIMAL_TARGETS) {
    for (const [level] of MINIMAL_SPELLINGS) assertClamp(model, level, level);
    assertClamp(model, "HIGH", "HIGH");
  }
  for (const level of ["MINIMAL", "XHIGH", "max"]) {
    const input = deepFreeze({ thinkingLevel: level });
    assert.equal(clamp(input, "claude-sonnet-4-5"), input, `claude-sonnet-4-5 keeps ${level}`);
    assert.equal(clamp(input, "gemini-2.5-pro"), input, `budget model keeps ${level}`);
  }
  for (const level of ["THINKING_LEVEL_UNSPECIFIED", "AUTO", "auto", "bogus", ""]) {
    const input = deepFreeze({ thinkingLevel: level, thinking_level: level });
    assert.equal(clamp(input, "gemini-4-carbon"), input, `unknown token ${level} untouched`);
  }
  const nonString = deepFreeze({ thinkingLevel: 2, thinking_level: null, thinkingBudget: 512 });
  assert.equal(clamp(nonString, "gemini-4-carbon"), nonString, "non-string levels untouched");
  assert.equal(typeof thinking.supportsGemini3MinimalThinking, "function", "still exported");
  assert.equal(thinking.supportsGemini3MinimalThinking("gemini-3.5-flash"), true);
  assert.equal(thinking.supportsGemini3MinimalThinking("gemini-3.8-flash"), false);
});

test("R11-P2-1 family fallback covers Gemini 3 / 4 ids no registry entry declares", () => {
  assertClamp("gemini-4.1-pro", "MINIMAL", "LOW");
  assertClamp("gemini-4.1-pro", "XHIGH", "HIGH");
  assertClamp("antigravity/gemini-4.1-pro", "thinking_level_minimal", "thinking_level_low");
  assertClamp("gemini-4-hydrogen-preview", "MAX", "XHIGH");
  assertClamp("gemini-4-hydrogen-preview", "XHIGH", "XHIGH");
  assertClamp("gemini-3.7-flash-preview", "MINIMAL", "LOW");
  assertClamp("gemini-3-flash", "MINIMAL", "MINIMAL");
  assertClamp("gemini-3-flash", "MAX", "HIGH");
});

test("R11-P2-1 an operator reasoning_efforts override on an explicit provider wins", async () => {
  const overrides = await import("../../src/lib/db/modelCapabilityOverrides.ts");
  const target = "gemini/gemini-4-carbon";
  const efforts = ["none", "low", "medium", "high", "xhigh", "max"];
  assert.ok(overrides.setModelCapabilityOverride(target, "reasoning_efforts", efforts));
  try {
    assertClamp(target, "MAX", "MAX");
    assertClamp(target, "NONE", "NONE");
    assertClamp(target, "MINIMAL", "LOW");
    assertClamp("gemini-4-carbon", "MAX", "HIGH");
  } finally {
    overrides.removeModelCapabilityOverride(target, "reasoning_efforts");
  }
  assertClamp(target, "MAX", "HIGH");
  assertClamp(target, "NONE", "LOW");
});

test("R11-P2-1 helper source names no private provider and reads the registry", () => {
  const source = fs.readFileSync(
    path.join(process.cwd(), "open-sse/translator/helpers/geminiThinkingAdaptation.ts"),
    "utf8"
  );
  assert.match(source, /getRegisteredProviders/, "dynamic registry scan");
  assert.match(source, /getResolvedModelCapabilities/, "explicit provider capabilities");
  const privateName = ["google", "gemini"].join("-");
  assert.ok(!source.includes(privateName), "no private provider identifier");
  assert.ok(source.split("\n").length <= 1000, "<= 1000 LOC");
});

function nativeThinkingBody(thinkingConfig: Json): Json {
  return ingress(
    { contents: [{ role: "user", parts: [{ text: "hi" }] }], generationConfig: { thinkingConfig } },
    "gemini/gemini-4-carbon"
  );
}

/** thinkingConfig on direct Gemini, Antigravity and gemini-cli for one ingress body. */
function thinkingOnAllTargets(model: string, body: Json): Array<[string, unknown]> {
  const cliOut = translateChatRequestToGeminiCli({ ...structuredClone(body), model }) as Json;
  return [
    [
      "gemini",
      rec(openaiToGeminiRequest(model, structuredClone(body), false)).generationConfig
        ?.thinkingConfig,
    ],
    [
      "antigravity",
      rec(
        openaiToAntigravityRequest(model, structuredClone(body), false, { projectId: "p" } as never)
      ).request?.generationConfig?.thinkingConfig,
    ],
    ["routed-gemini", egress(FORMATS.GEMINI, model, body).generationConfig?.thinkingConfig],
    ["gemini-cli", cliOut.body?.request?.generationConfig?.thinkingConfig],
  ];
}

function assertEndToEnd(model: string, thinkingConfig: Json, expectedLevel: string): void {
  const body = nativeThinkingBody(thinkingConfig);
  const expected = { thinkingLevel: expectedLevel, includeThoughts: true };
  for (const [target, actual] of thinkingOnAllTargets(model, body)) {
    assert.deepEqual(actual, expected, `${model} on ${target} (${JSON.stringify(thinkingConfig)})`);
  }
  assert.deepEqual(resolveV1betaThinkingConfig(model, body), expected, `${model} resolver`);
  assert.deepEqual(readGeminiCliThinkingHint(body, model), expected, `${model} cli hint`);
}

test("R11-P2-1 end-to-end: /v1beta MINIMAL reaches every Gemini-family target as LOW", () => {
  for (const model of NO_MINIMAL_TARGETS) {
    assertEndToEnd(model, { thinkingLevel: "MINIMAL" }, "LOW");
    assertEndToEnd(model, { thinking_level: "MINIMAL" }, "LOW");
    assertEndToEnd(model, { thinkingLevel: "THINKING_LEVEL_MINIMAL" }, "THINKING_LEVEL_LOW");
  }
  assertEndToEnd("gemini-3-pro-image", { thinkingLevel: "medium" }, "high");
});

test("R11-P2-1 end-to-end: XHIGH / MAX clamp to HIGH except on gemini-4-hydrogen", () => {
  for (const model of HIGH_CAPPED_TARGETS) {
    assertEndToEnd(model, { thinkingLevel: "XHIGH" }, "HIGH");
    assertEndToEnd(model, { thinkingLevel: "max" }, "high");
  }
  assertEndToEnd("gemini-4-hydrogen", { thinkingLevel: "XHIGH" }, "XHIGH");
  assertEndToEnd("gemini-4-hydrogen", { thinkingLevel: "MAX" }, "XHIGH");
});

test("R11-P2-1 end-to-end controls: MINIMAL-capable targets keep MINIMAL", () => {
  for (const model of MINIMAL_TARGETS) {
    assertEndToEnd(model, { thinkingLevel: "MINIMAL" }, "MINIMAL");
    assertEndToEnd(model, { thinking_level: "minimal" }, "minimal");
  }
});

test("R11-P2-1 gemini-cli handleReasoningParameters clamps a caller thinkingConfig", () => {
  const cases: Array<[string, Json, Json]> = [
    ["gemini-4-carbon", { thinking_level: "MINIMAL" }, { thinking_level: "LOW" }],
    [
      "gemini-4-argon",
      { thinkingLevel: "thinking_level_minimal" },
      { thinkingLevel: "thinking_level_low" },
    ],
    ["gemini-pro-latest", { thinkingLevel: "XHIGH" }, { thinkingLevel: "HIGH" }],
    ["gemini-cli/gemini-4-hydrogen", { thinkingLevel: "MAX" }, { thinkingLevel: "XHIGH" }],
    ["gemini-3.5-flash", { thinkingLevel: "MINIMAL" }, { thinkingLevel: "MINIMAL" }],
  ];
  for (const [model, thinkingConfig, expected] of cases) {
    const payload = deepFreeze({ thinkingConfig });
    assert.deepEqual(handleReasoningParameters(payload, model), expected, `${model} top-level`);
    const nested = deepFreeze({ generationConfig: { thinkingConfig } });
    assert.deepEqual(handleReasoningParameters(nested, model), expected, `${model} nested`);
  }
});

// ---------------------------------------------------------------------------
// R11-P2-2: `__proto__` stays an own data property in schema maps
// ---------------------------------------------------------------------------

const PROTO_GEMINI_SCHEMA =
  '{"type":"OBJECT","properties":{"__proto__":{"type":"STRING"},"safe":{"type":"INTEGER"}},"required":["__proto__"]}';
const PROTO_JSON_SCHEMA =
  '{"type":"object","properties":{"__proto__":{"type":"string"},"safe":{"type":"integer"}},"$defs":{"__proto__":{"type":"string"}},"required":["__proto__"]}';

/** `map` holds an own enumerable `__proto__` entry and a plain Object prototype. */
function assertOwnProto(map: unknown, expected: unknown, label: string): void {
  assert.ok(map && typeof map === "object", `${label}: is an object`);
  assert.ok(hasOwn(map, "__proto__"), `${label}: own __proto__`);
  assert.ok(Object.keys(map as object).includes("__proto__"), `${label}: enumerable __proto__`);
  assert.equal(Object.getPrototypeOf(map), Object.prototype, `${label}: prototype intact`);
  const entry = Object.getOwnPropertyDescriptor(map, "__proto__");
  assert.deepEqual(entry?.value, expected, `${label}: __proto__ value`);
  assert.equal(({} as Json).type, undefined, `${label}: Object.prototype not polluted`);
}

test("R11-P2-2 portable converter keeps an own __proto__ property", () => {
  const out = convert(JSON.parse(PROTO_GEMINI_SCHEMA));
  assertOwnProto(out.properties, { type: "string" }, "properties");
  assert.deepEqual(out.properties.safe, { type: "integer" });
  assert.deepEqual(out.required, ["__proto__"]);
  assert.ok(JSON.stringify(out).includes('"__proto__":{"type":"string"}'), JSON.stringify(out));
  assert.deepEqual(Object.keys(out.properties), ["__proto__", "safe"], "order preserved");
});

test("R11-P2-2 $defs / definitions / patternProperties keep an own __proto__", () => {
  const out = convert(
    JSON.parse(
      '{"type":"OBJECT","$defs":{"__proto__":{"type":"STRING"}},"definitions":{"__proto__":{"type":"NUMBER"}},"patternProperties":{"__proto__":{"type":"BOOLEAN"}},"properties":{"a":{"$ref":"#/$defs/__proto__"}}}'
    )
  );
  assertOwnProto(out.$defs, { type: "string" }, "$defs");
  assertOwnProto(out.definitions, { type: "number" }, "definitions");
  assertOwnProto(out.patternProperties, { type: "boolean" }, "patternProperties");
  assert.deepEqual(out.properties.a, { $ref: "#/$defs/__proto__" });

  const nullable = convert(
    JSON.parse(
      '{"nullable":true,"$defs":{"__proto__":{"type":"STRING"}},"oneOf":[{"$ref":"#/$defs/__proto__"},{"type":"NUMBER"}]}'
    )
  );
  assertOwnProto(nullable.$defs, { type: "string" }, "hoisted $defs");
});

test("R11-P2-2 a schema-level __proto__ key survives conversion and the depth fallback", () => {
  const shallow = convert(JSON.parse('{"type":"STRING","__proto__":{"description":"x"}}'));
  assertOwnProto(shallow, { description: "x" }, "converted node");
  assert.equal(shallow.type, "string");

  // 33 nested `items` put the leaf past the depth guard (shallow fallback, no recursion).
  let node: Json = JSON.parse('{"type":"STRING","nullable":true,"__proto__":{"description":"x"}}');
  const leaf = node;
  for (let i = 0; i < 33; i++) node = { type: "ARRAY", items: node };
  let out = convert(node);
  for (let i = 0; i < 33; i++) out = rec(out.items);
  assert.equal(out.type, "STRING", "shallow fallback leaves the type untouched");
  assert.equal(hasOwn(out, "nullable"), false, "shallow fallback drops nullable");
  assertOwnProto(out, { description: "x" }, "shallow fallback node");
  assert.ok(hasOwn(leaf, "nullable"), "caller schema untouched");
});

function kiroToolSchemas(payload: unknown): Json[] {
  return collect(payload, (n) => n.toolSpecification !== undefined).map(
    (n) => rec(rec(n.toolSpecification).inputSchema).json
  );
}

const protoTool = (parameters: unknown): Json => ({
  type: "function",
  function: { name: "lookup", description: "d", parameters },
});

test("R11-P2-2 Kiro tool-schema sanitizer keeps an own __proto__ (direct + payload)", () => {
  const sanitized = normalizeKiroToolSchema(JSON.parse(PROTO_JSON_SCHEMA)) as Json;
  assertOwnProto(sanitized.properties, { type: "string" }, "kiro properties");
  assertOwnProto(sanitized.$defs, { type: "string" }, "kiro $defs");
  assert.equal(JSON.stringify(sanitized), JSON.stringify(JSON.parse(PROTO_JSON_SCHEMA)));

  const body = {
    messages: [{ role: "user", content: "hi" }],
    tools: [protoTool(JSON.parse(PROTO_JSON_SCHEMA))],
  };
  for (const [label, payload] of [
    ["direct", buildKiroPayload("claude-sonnet-4-5", structuredClone(body), false, null)],
    ["routed", egress(FORMATS.KIRO, "claude-sonnet-4-5", body)],
  ] as Array<[string, Json]>) {
    const [schema] = kiroToolSchemas(payload);
    assertOwnProto(schema?.properties, { type: "string" }, `${label}: properties`);
    assertOwnProto(schema?.$defs, { type: "string" }, `${label}: $defs`);
    assert.ok(JSON.stringify(payload).includes('"__proto__":{"type":"string"}'), label);
  }
});

test("R11-P2-2 Antigravity allOf merge keeps an own __proto__ property", () => {
  const input = JSON.parse(
    '{"type":"object","allOf":[{"properties":{"__proto__":{"type":"string"}},"required":["__proto__"]},{"properties":{"safe":{"type":"integer"}}}]}'
  );
  const out = cleanJSONSchemaForAntigravity(input) as Json;
  assertOwnProto(out.properties, { type: "string" }, "merged properties");
  assert.deepEqual(out.properties.safe, { type: "integer" });
  assert.deepEqual(out.required, ["__proto__"], "required kept (property exists)");
  assert.ok(hasOwn(input, "allOf"), "caller schema untouched");
});

test("R11-P2-2 /v1beta ingress keeps __proto__ in responseSchema and tool parameters", () => {
  const native = JSON.parse(
    `{"contents":[{"role":"user","parts":[{"text":"hi"}]}],"generationConfig":{"responseMimeType":"application/json","responseSchema":${PROTO_GEMINI_SCHEMA}},"tools":[{"functionDeclarations":[{"name":"lookup","parameters":${PROTO_GEMINI_SCHEMA}}]}]}`
  );
  const body = ingress(native);
  const responseSchema = rec(rec(body.response_format).json_schema).schema;
  assertOwnProto(rec(responseSchema).properties, { type: "string" }, "response_format schema");
  const params = rec(rec(list(body.tools)[0]).function).parameters;
  assertOwnProto(rec(params).properties, { type: "string" }, "tool parameters");

  const [kiroSchema] = kiroToolSchemas(egress(FORMATS.KIRO, "claude-sonnet-4-5", body));
  assertOwnProto(kiroSchema?.properties, { type: "string" }, "kiro egress");
  const openai = egress(FORMATS.OPENAI, "gpt-4o", body);
  const openaiParams = rec(rec(list(openai.tools)[0]).function).parameters;
  assertOwnProto(rec(openaiParams).properties, { type: "string" }, "openai egress");
});

// ---------------------------------------------------------------------------
// R11-P2-3: nullable oneOf → outer anyOf with a null alternative
// ---------------------------------------------------------------------------

function typeMatches(type: unknown, value: unknown): boolean {
  switch (type) {
    case "null":
      return value === null;
    case "boolean":
      return typeof value === "boolean";
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number";
    case "integer":
      return Number.isInteger(value);
    case "array":
      return Array.isArray(value);
    case "object":
      return !!value && typeof value === "object" && !Array.isArray(value);
    default:
      return false;
  }
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/**
 * Minimal JSON Schema validator (type, const, enum, required, anyOf, oneOf, allOf, not,
 * if / then / else, `$ref` into the root `$defs` / `definitions`, booleans, `{}`).
 */
function validates(schema: unknown, value: unknown, root: Json = rec(schema)): boolean {
  if (schema === true) return true;
  if (schema === false) return false;
  const s = rec(schema);
  const check = (sub: unknown) => validates(sub, value, root);
  if (typeof s.$ref === "string") {
    const match = /^#\/(\$defs|definitions)\/(.+)$/.exec(s.$ref);
    const defs = rec(root[match?.[1] ?? ""]);
    assert.ok(match && hasOwn(defs, match[2]), `unresolvable $ref ${s.$ref}`);
    if (!check(Object.getOwnPropertyDescriptor(defs, match[2])?.value)) return false;
  }
  if (s.type !== undefined && ![s.type].flat().some((t) => typeMatches(t, value))) return false;
  if (hasOwn(s, "const") && !same(s.const, value)) return false;
  if (Array.isArray(s.enum) && !s.enum.some((entry: unknown) => same(entry, value))) return false;
  if (Array.isArray(s.required) && typeMatches("object", value)) {
    if (!s.required.every((key: string) => hasOwn(value, key))) return false;
  }
  if (Array.isArray(s.allOf) && !s.allOf.every(check)) return false;
  if (Array.isArray(s.anyOf) && !s.anyOf.some(check)) return false;
  if (Array.isArray(s.oneOf) && s.oneOf.filter(check).length !== 1) return false;
  if (s.not !== undefined && check(s.not)) return false;
  if (s.if !== undefined) {
    const branch = check(s.if) ? s.then : s.else;
    if (branch !== undefined && !check(branch)) return false;
  }
  return true;
}

type NullableCase = { label: string; schema: Json; valid: unknown[]; invalid: unknown[] };

const NULLABLE_ONEOF_CASES: NullableCase[] = [
  {
    label: "nested nullable anyOf branch",
    schema: {
      nullable: true,
      oneOf: [{ anyOf: [{ type: "STRING" }, { type: "NULL" }] }, { type: "NUMBER" }],
    },
    valid: [null, "s", 4.5],
    invalid: [true, {}],
  },
  {
    label: "nullable $ref branch",
    schema: {
      $defs: { X: { type: "STRING" } },
      nullable: true,
      oneOf: [{ $ref: "#/$defs/X", nullable: true }, { type: "NUMBER" }],
    },
    valid: [null, "s", 1],
    invalid: [false, []],
  },
  {
    label: "empty {} branch",
    schema: { nullable: true, oneOf: [{}, { type: "NUMBER" }] },
    valid: [null, "s", true],
    invalid: [42],
  },
  {
    label: "boolean true branch",
    schema: { nullable: true, oneOf: [true, { type: "NUMBER" }] },
    valid: [null, "s"],
    invalid: [42],
  },
  {
    label: "allOf / not branches",
    schema: {
      nullable: true,
      oneOf: [{ allOf: [{ type: "STRING" }] }, { not: { type: "NUMBER" } }],
    },
    valid: [null, true],
    invalid: ["s", 1],
  },
  {
    label: "plain non-nullable branches",
    schema: { nullable: true, oneOf: [{ type: "STRING" }, { type: "INTEGER" }] },
    valid: [null, "s", 3],
    invalid: [1.5, true],
  },
  {
    label: "typed object oneOf",
    schema: {
      type: "OBJECT",
      oneOf: [{ required: ["a"] }, { required: ["b"] }],
      nullable: true,
      description: "pick",
    },
    valid: [null, { a: 1 }, { b: 2 }],
    invalid: [{ a: 1, b: 2 }, {}, "x"],
  },
];

for (const c of NULLABLE_ONEOF_CASES) {
  test(`R11-P2-3 nullable oneOf (${c.label}) gains an outer anyOf null alternative`, () => {
    const input = deepFreeze(structuredClone(c.schema));
    const out = convert(input);
    const shape = JSON.stringify(out);
    for (const value of c.valid) {
      assert.equal(validates(out, value), true, `${JSON.stringify(value)} validates: ${shape}`);
    }
    for (const value of c.invalid) {
      assert.equal(validates(out, value), false, `${JSON.stringify(value)} rejected: ${shape}`);
    }
    assert.equal(isOpenAIObjectRootJsonSchema(out), false, "never an OpenAI object root");
    assert.equal(out.oneOf, undefined, `oneOf is not edited in place at the root: ${shape}`);
    assert.equal(list(out.anyOf).length, 2, shape);
    assert.deepEqual(list(out.anyOf)[1], { type: "null" }, "outer null alternative");
    const inner = rec(list(out.anyOf)[0]);
    assert.equal(list(inner.oneOf).length, list(c.schema.oneOf).length, "no extra oneOf branch");
    assert.ok(!list(inner.oneOf).some((b) => same(b, { type: "null" })), "no null oneOf branch");
  });
}

test("R11-P2-3 exact shapes: $defs and annotations hoisted to the outer wrapper", () => {
  assert.deepEqual(convert(NULLABLE_ONEOF_CASES[1].schema), {
    anyOf: [
      { oneOf: [{ anyOf: [{ $ref: "#/$defs/X" }, { type: "null" }] }, { type: "number" }] },
      { type: "null" },
    ],
    $defs: { X: { type: "string" } },
  });
  assert.deepEqual(convert(NULLABLE_ONEOF_CASES[6].schema), {
    anyOf: [
      { type: "object", oneOf: [{ required: ["a"] }, { required: ["b"] }] },
      { type: "null" },
    ],
    description: "pick",
  });
  assert.deepEqual(convert({ oneOf: [{ type: "STRING" }, { type: "NULL" }], nullable: true }), {
    anyOf: [{ oneOf: [{ type: "string" }, { type: "null" }] }, { type: "null" }],
  });
});

test("R11-P2-3 nullable if / then / else is wrapped; anyOf keeps the flat null branch", () => {
  const conditional = convert({
    type: "STRING",
    if: { type: "NULL" },
    then: false,
    nullable: true,
  });
  assert.deepEqual(conditional, {
    anyOf: [{ type: "string", if: { type: "null" }, then: false }, { type: "null" }],
  });
  assert.equal(validates(conditional, null), true, "null validates past the conditional");
  assert.equal(validates(conditional, "s"), true);

  // Controls: anyOf is inclusive, so the readable flat form stays.
  assert.deepEqual(convert({ anyOf: [{ type: "STRING" }, { type: "INTEGER" }], nullable: true }), {
    anyOf: [{ type: "string" }, { type: "integer" }, { type: "null" }],
  });
  assert.deepEqual(convert({ anyOf: [{ type: "STRING" }, { type: "NULL" }], nullable: true }), {
    anyOf: [{ type: "string" }, { type: "null" }],
  });
  assert.deepEqual(convert({ type: "STRING", nullable: true }), { type: ["string", "null"] });
});

test("R11-P2-3 a nullable oneOf root routes non-Gemini targets to system guidance", () => {
  const responseSchema = NULLABLE_ONEOF_CASES[6].schema;
  const body = ingress({
    contents: [{ role: "user", parts: [{ text: "hi" }] }],
    generationConfig: { responseMimeType: "application/json", responseSchema },
  });
  assert.equal(body.response_format, undefined, "no portable json_schema response_format");
  const openai = egress(FORMATS.OPENAI, "gpt-4o", body);
  assert.equal(openai.response_format, undefined);
  const system = list(openai.messages)
    .filter((m) => rec(m).role === "system")
    .map((m) => JSON.stringify(rec(m).content))
    .join("\n");
  assert.match(system, /anyOf/, "guidance carries the wrapped schema");
  assert.doesNotMatch(system, /nullable/, "no OpenAPI keyword in guidance");
  const gemini = egress(FORMATS.GEMINI, "gemini-2.5-pro", body);
  assert.ok(gemini.generationConfig?.responseSchema, "Gemini keeps a native responseSchema");
});
