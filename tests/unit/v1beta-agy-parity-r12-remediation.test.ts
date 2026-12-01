// /v1beta (agy / @google/genai) parity — Round 12 review remediation regressions:
//   - R12-P2-1: native /v1beta tool `parameters` (OpenAPI `nullable: true`) and
//     `parametersJsonSchema` (`type: [T, "null"]`, `anyOf` with a null branch) keep
//     their nullability on direct Gemini and Antigravity egress. The ingress marks the
//     body with `_omnirouteGeminiV1betaTools` and buildGeminiTools opts in to
//     `preserveNullable`, so primitives, arrays + items, nested objects and enums come
//     out as `nullable: true` (no `null` enum value), `required` stays intact, the
//     Antigravity Claude-path second pass keeps it, and no hint key leaks anywhere.
//     Plain OpenAI tool schemas and the default cleanJSONSchemaForAntigravity call
//     keep the default flattening.
//   - R12-P2-2: Kiro has no native `response_format`, so a portable `json_schema` /
//     `json_object` (direct OpenAI, or an object-root / MIME-only /v1beta format) is
//     inlined as system guidance exactly once, on both the routed translateRequest
//     path and a direct buildKiroPayload call, without mutating the caller. Every
//     other target keeps its existing response-format handling.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-v1beta-agy-r12-"));

const { convertGeminiToInternal } =
  await import("../../src/app/api/v1beta/models/[...path]/convertGeminiToInternal.ts");
const { translateChatRequestToGeminiCli } =
  await import("../../open-sse/translator/request/geminiCli.ts");
const { openaiToGeminiRequest, openaiToAntigravityRequest } =
  await import("../../open-sse/translator/request/openai-to-gemini.ts");
const v1betaParity =
  await import("../../open-sse/translator/request/openai-to-gemini/v1betaParity.ts");
const { translateRequest } = await import("../../open-sse/translator/index.ts");
const { FORMATS } = await import("../../open-sse/translator/formats.ts");
const hints = await import("../../open-sse/translator/helpers/geminiV1betaHints.ts");
const { buildGeminiTools } =
  await import("../../open-sse/translator/helpers/geminiToolsSanitizer.ts");
const { cleanJSONSchemaForAntigravity } =
  await import("../../open-sse/translator/helpers/geminiHelper.ts");
const { buildKiroPayload } = await import("../../open-sse/translator/request/openai-to-kiro.ts");

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>;
type Fn = (...args: unknown[]) => unknown;

/** Resolve an export lazily so a missing one fails the individual test, not the file. */
function exported(mod: unknown, name: string): Fn {
  const fn = (mod as Record<string, unknown>)[name];
  assert.equal(typeof fn, "function", `exports ${name}`);
  return fn as Fn;
}

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

const TOOLS_HINT = "_omnirouteGeminiV1betaTools";

const rec = (value: unknown): Json =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Json) : {};
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const hasOwn = (value: unknown, key: string): boolean =>
  Object.prototype.hasOwnProperty.call(value, key);
const countOf = (haystack: string, needle: string): number => haystack.split(needle).length - 1;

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

/** Every string value anywhere in `payload`. */
function stringsOf(payload: unknown, out: string[] = []): string[] {
  if (typeof payload === "string") out.push(payload);
  else if (Array.isArray(payload)) payload.forEach((item) => stringsOf(item, out));
  else if (payload && typeof payload === "object") {
    for (const value of Object.values(payload)) stringsOf(value, out);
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

function ingress(body: Json, model = "gemini/gemini-2.5-pro"): Json {
  return convertGeminiToInternal(body as never, model, false) as Json;
}

function egress(target: string, model: string, body: Json): Json {
  return translateRequest(FORMATS.OPENAI, target, model, structuredClone(body), false, {
    projectId: "p",
  }) as Json;
}

function geminiCliBody(body: Json): Json {
  return rec(
    translateChatRequestToGeminiCli({ ...structuredClone(body), model: "gemini-3-pro-preview" })
      .body
  );
}

const kiroDirect = (body: Json): Json =>
  buildKiroPayload("claude-sonnet-4-5", body, false, null) as Json;
const kiroRouted = (body: Json): Json =>
  translateRequest(FORMATS.OPENAI, FORMATS.KIRO, "claude-sonnet-4-5", body, false, {
    projectId: "p",
  }) as Json;

// ---------------------------------------------------------------------------
// R12-P2-1 fixtures
// ---------------------------------------------------------------------------

const NULLABLE_PARAMETERS = {
  type: "OBJECT",
  properties: {
    userId: { type: "STRING" },
    nickname: { type: "STRING", nullable: true },
    tags: { type: "ARRAY", nullable: true, items: { type: "STRING", nullable: true } },
    profile: {
      type: "OBJECT",
      nullable: true,
      properties: { bio: { type: "STRING", nullable: true } },
    },
    status: { type: "STRING", enum: ["a", "b"], nullable: true },
  },
  required: ["userId", "nickname"],
};

const NULLABLE_JSON_SCHEMA = {
  type: "object",
  properties: {
    label: { type: ["string", "null"] },
    count: { anyOf: [{ type: "integer" }, { type: "null" }] },
  },
};

function v1betaToolsBody(): Json {
  return {
    contents: [{ role: "user", parts: [{ text: "Save the user." }] }],
    tools: [
      {
        functionDeclarations: [
          { name: "save_user", description: "Save a user", parameters: NULLABLE_PARAMETERS },
          { name: "lookup", description: "Look up", parametersJsonSchema: NULLABLE_JSON_SCHEMA },
        ],
      },
    ],
  };
}

function declarations(tools: unknown): Map<string, Json> {
  const out = new Map<string, Json>();
  for (const tool of list(tools)) {
    for (const decl of list(rec(tool).functionDeclarations)) {
      out.set(String(rec(decl).name), rec(decl));
    }
  }
  return out;
}

/** Gemini `Schema` (OpenAPI) nullability on every nullable field of both declarations. */
function assertGeminiNullable(tools: unknown, label: string): void {
  const decls = declarations(tools);
  const save = rec(decls.get("save_user")?.parameters);
  const props = rec(save.properties);
  assert.deepEqual(save.required, ["userId", "nickname"], `${label}: required intact`);
  assert.deepEqual(props.userId, { type: "string" }, `${label}: non-nullable userId untouched`);
  assert.deepEqual(props.nickname, { type: "string", nullable: true }, `${label}: nickname`);
  assert.equal(props.tags?.type, "array", `${label}: tags type`);
  assert.equal(props.tags?.nullable, true, `${label}: tags nullable`);
  assert.deepEqual(props.tags?.items, { type: "string", nullable: true }, `${label}: tag items`);
  assert.equal(props.profile?.type, "object", `${label}: profile type`);
  assert.equal(props.profile?.nullable, true, `${label}: profile nullable`);
  assert.deepEqual(
    props.profile?.properties?.bio,
    { type: "string", nullable: true },
    `${label}: nested bio`
  );
  assert.deepEqual(
    props.status,
    { type: "string", enum: ["a", "b"], nullable: true },
    `${label}: nullable enum without a null value`
  );

  const lookup = rec(rec(decls.get("lookup")?.parameters).properties);
  assert.deepEqual(lookup.label, { type: "string", nullable: true }, `${label}: label`);
  assert.deepEqual(lookup.count, { type: "integer", nullable: true }, `${label}: count`);

  const unions = collect(tools, (node) => Array.isArray(node.type) || hasOwn(node, "anyOf"));
  assert.deepEqual(unions, [], `${label}: no JSON Schema unions reach Gemini`);
  const nullEnums = collect(tools, (n) => list(n.enum).some((v) => v === null || v === "null"));
  assert.deepEqual(nullEnums, [], `${label}: no null enum value`);
}

const isNullUnion = (schema: unknown): boolean => {
  const node = rec(schema);
  return (
    list(node.type).includes("null") ||
    list(node.anyOf).some((branch) => rec(branch).type === "null")
  );
};

// ---------------------------------------------------------------------------
// R12-P2-1: hint inventory + ingress marker
// ---------------------------------------------------------------------------

test("R12-P2-1 GEMINI_V1BETA_TOOLS_HINT is a canonical, prefix-stripped /v1beta hint", () => {
  const h = hints as Json;
  assert.equal(h.GEMINI_V1BETA_TOOLS_HINT, TOOLS_HINT);
  assert.ok(list(h.GEMINI_V1BETA_HINT_KEYS).includes(TOOLS_HINT), "in GEMINI_V1BETA_HINT_KEYS");
  const has = exported(hints, "hasGeminiV1betaToolsHint");
  assert.equal(has({ [TOOLS_HINT]: true }), true);
  for (const value of [undefined, false, "true", 1, null]) {
    assert.equal(has({ [TOOLS_HINT]: value }), false, `non-true value ${String(value)}`);
  }
  assert.equal(has(null), false);
  assert.equal(has([]), false);
  assert.equal(exported(v1betaParity, "hasGeminiV1betaToolsHint"), has, "re-exported");
  const body: Json = { model: "m", [TOOLS_HINT]: true };
  hints.deleteGeminiV1betaHints(body);
  assert.deepEqual(body, { model: "m" }, "deleteGeminiV1betaHints strips it");
});

test("R12-P2-1 /v1beta functionDeclarations mark the internal body; no declarations, no marker", () => {
  const internal = ingress(v1betaToolsBody());
  assert.equal(internal[TOOLS_HINT], true, "functionDeclarations set the tools hint");
  assert.equal(list(internal.tools).length, 2);

  const contents = [{ role: "user", parts: [{ text: "hi" }] }];
  for (const [label, body] of [
    ["no tools", { contents }],
    ["googleSearch only", { contents, tools: [{ googleSearch: {} }] }],
    ["empty declarations", { contents, tools: [{ functionDeclarations: [] }] }],
  ] as Array<[string, Json]>) {
    const out = ingress(body);
    assert.equal(hasOwn(out, TOOLS_HINT), false, `${label}: no tools hint`);
    assert.equal(out.tools, undefined, `${label}: no tools`);
  }
});

// ---------------------------------------------------------------------------
// R12-P2-1: Gemini-family egress keeps nullability
// ---------------------------------------------------------------------------

test("R12-P2-1 direct Gemini restores nullable: true on every nullable tool field", () => {
  const internal = deepFreeze(ingress(v1betaToolsBody()));
  const direct = openaiToGeminiRequest("gemini-2.5-pro", structuredClone(internal), false) as Json;
  assertGeminiNullable(direct.tools, "openaiToGeminiRequest");
  assert.deepEqual(findLeakedInternalKeys(direct), [], "direct: zero _omniroute keys");

  const routed = egress(FORMATS.GEMINI, "gemini-2.5-pro", internal);
  assertGeminiNullable(routed.tools, "translateRequest(gemini)");
  assert.deepEqual(findLeakedInternalKeys(routed), [], "routed: zero _omniroute keys");
});

test("R12-P2-1 Antigravity restores nullable: true across parameters and parametersJsonSchema", () => {
  const internal = deepFreeze(ingress(v1betaToolsBody()));
  const direct = openaiToAntigravityRequest(
    "gemini-3-pro-preview",
    structuredClone(internal),
    false
  ) as Json;
  assertGeminiNullable(rec(direct.request).tools, "openaiToAntigravityRequest");
  assert.deepEqual(findLeakedInternalKeys(direct), [], "direct: zero _omniroute keys");

  const routed = egress(FORMATS.ANTIGRAVITY, "gemini-3-pro-preview", internal);
  assertGeminiNullable(rec(routed.request).tools, "translateRequest(antigravity)");
  assert.deepEqual(findLeakedInternalKeys(routed), [], "routed: zero _omniroute keys");

  // The Antigravity executor's Claude-model sanitizer re-runs buildGeminiTools without
  // options: an explicit `nullable: true` must survive that second pass.
  const second = buildGeminiTools(rec(direct.request).tools);
  assertGeminiNullable(second, "antigravity Claude-path second pass");
});

test("R12-P2-1 Gemini CLI keeps preserving nullability and leaks no hint", () => {
  const internal = ingress(v1betaToolsBody());
  const body = geminiCliBody(internal);
  const decls = declarations(rec(body.request).tools);
  const save = rec(rec(decls.get("save_user")?.parametersJsonSchema).properties);
  assert.equal(save.nickname?.nullable, true, "nickname");
  assert.equal(save.tags?.nullable, true, "tags");
  assert.equal(save.tags?.items?.nullable, true, "tag items");
  assert.equal(save.profile?.nullable, true, "profile");
  assert.equal(save.profile?.properties?.bio?.nullable, true, "nested bio");
  assert.equal(save.status?.nullable, true, "status");
  assert.equal(save.userId?.nullable, undefined, "userId stays non-nullable");
  const lookup = rec(rec(decls.get("lookup")?.parametersJsonSchema).properties);
  assert.equal(lookup.label?.nullable, true, "label");
  assert.ok(lookup.count?.nullable === true || isNullUnion(lookup.count), "count stays nullable");
  assert.deepEqual(findLeakedInternalKeys(body.request), [], "zero _omniroute keys in request");
});

// ---------------------------------------------------------------------------
// R12-P2-1: non-Gemini targets keep portable JSON Schema, zero leaks
// ---------------------------------------------------------------------------

test("R12-P2-1 non-Gemini targets get JSON Schema null unions and zero _omniroute keys", () => {
  const internal = deepFreeze(ingress(v1betaToolsBody()));
  const outputs: Array<[string, Json]> = [
    ["openai", egress(FORMATS.OPENAI, "gpt-4o", internal)],
    ["responses", egress(FORMATS.OPENAI_RESPONSES, "gpt-4o", internal)],
    ["claude", egress(FORMATS.CLAUDE, "claude-sonnet-4-5", internal)],
    ["cursor", egress(FORMATS.CURSOR, "gpt-4o", internal)],
    ["kiro", egress(FORMATS.KIRO, "claude-sonnet-4-5", internal)],
    ["kiro-direct", kiroDirect(structuredClone(internal))],
  ];
  for (const [label, out] of outputs) {
    assert.deepEqual(findLeakedInternalKeys(out), [], `${label}: zero _omniroute keys`);
    assert.doesNotMatch(JSON.stringify(out), /_omniroute/, `${label}: serialized payload clean`);
    const saveSchemas = collect(out, (node) => hasOwn(rec(node.properties), "nickname"));
    assert.equal(saveSchemas.length, 1, `${label}: one save_user schema`);
    const props = rec(saveSchemas[0].properties);
    for (const field of ["nickname", "tags", "profile", "status"]) {
      assert.ok(isNullUnion(props[field]), `${label}: ${field} is a null union`);
      assert.equal(props[field]?.nullable, undefined, `${label}: ${field} has no OpenAPI nullable`);
    }
    assert.ok(isNullUnion(props.tags.items), `${label}: tag items null union`);
    assert.ok(isNullUnion(props.profile.properties.bio), `${label}: nested bio null union`);
    assert.deepEqual(props.userId, { type: "string" }, `${label}: userId`);
    const lookupSchemas = collect(out, (node) => hasOwn(rec(node.properties), "count"));
    assert.equal(lookupSchemas.length, 1, `${label}: one lookup schema`);
    const lookup = rec(lookupSchemas[0].properties);
    assert.ok(isNullUnion(lookup.label) && isNullUnion(lookup.count), `${label}: lookup unions`);
  }
});

// ---------------------------------------------------------------------------
// R12-P2-1: controls (default flattening)
// ---------------------------------------------------------------------------

test("R12-P2-1 control: default cleanJSONSchemaForAntigravity still flattens without nullable", () => {
  const schema = { type: "object", properties: { value: { type: ["string", "null"] } } };
  const out = rec(cleanJSONSchemaForAntigravity(schema));
  assert.equal(out.properties.value.type, "string");
  assert.ok(!hasOwn(out.properties.value, "nullable"), "default call adds no nullable");
  const kept = rec(cleanJSONSchemaForAntigravity(schema, { preserveNullable: true }));
  assert.deepEqual(kept.properties.value, { type: "string", nullable: true });
});

test("R12-P2-1 control: plain OpenAI tool schemas keep default flattening on Gemini", () => {
  const openaiTools = [
    {
      type: "function",
      function: {
        name: "plain",
        description: "",
        parameters: {
          type: "object",
          properties: {
            value: { type: ["string", "null"] },
            count: { anyOf: [{ type: "integer" }, { type: "null" }] },
          },
        },
      },
    },
  ];
  const body: Json = {
    model: "m",
    messages: [{ role: "user", content: "hi" }],
    tools: openaiTools,
  };
  for (const [label, out] of [
    ["direct gemini", openaiToGeminiRequest("gemini-2.5-pro", structuredClone(body), false)],
    ["antigravity", rec((openaiToAntigravityRequest as Fn)("gemini-3-pro-preview", body, false))],
    ["routed gemini", egress(FORMATS.GEMINI, "gemini-2.5-pro", body)],
  ] as Array<[string, Json]>) {
    const tools = label === "antigravity" ? rec(out.request).tools : out.tools;
    const props = rec(rec(declarations(tools).get("plain")?.parameters).properties);
    assert.deepEqual(props.value, { type: "string" }, `${label}: value flattened`);
    assert.deepEqual(props.count, { type: "integer" }, `${label}: count flattened`);
  }

  const defaults = declarations(buildGeminiTools(openaiTools));
  assert.deepEqual(
    rec(defaults.get("plain")?.parameters).properties.value,
    { type: "string" },
    "buildGeminiTools default keeps flattening"
  );
  const preserved = declarations(
    (buildGeminiTools as Fn)(openaiTools, { preserveNullable: true }) as unknown
  );
  assert.deepEqual(
    rec(preserved.get("plain")?.parameters).properties,
    { value: { type: "string", nullable: true }, count: { type: "integer", nullable: true } },
    "buildGeminiTools preserveNullable restores nullable"
  );
});

// ---------------------------------------------------------------------------
// R12-P2-2 fixtures
// ---------------------------------------------------------------------------

const SCHEMA_MARKER = "You must respond ONLY with valid JSON that conforms to this JSON schema";
const JSON_MODE = "Respond ONLY with valid JSON.";
const OUR_MARKERS = [SCHEMA_MARKER, JSON_MODE];

const OBJECT_RESPONSE_SCHEMA = {
  type: "OBJECT",
  properties: { verdict_code: { type: "STRING" }, score_num: { type: "INTEGER" } },
  required: ["verdict_code"],
};
const OBJECT_RESPONSE_JSON_SCHEMA = {
  type: "object",
  properties: { verdict_code: { type: "string" }, score_num: { type: "integer" } },
  required: ["verdict_code"],
};

type SystemVariant = "none" | "string" | "array";

function v1betaFormatBody(
  generationConfig: Json,
  text = "Judge this.",
  system: SystemVariant = "none"
): Json {
  const body: Json = { contents: [{ role: "user", parts: [{ text }] }], generationConfig };
  if (system !== "none") body.systemInstruction = { parts: [{ text: "Be terse." }] };
  const internal = ingress(body, "kiro/claude-sonnet-4-5");
  if (system === "array") {
    const idx = list(internal.messages).findIndex((m) => rec(m).role === "system");
    internal.messages[idx] = { role: "system", content: [{ type: "text", text: "Be terse." }] };
  }
  return internal;
}

function openaiBody(responseFormat: unknown, text = "Judge this."): Json {
  const body: Json = { model: "kr/claude-sonnet-4-5", messages: [{ role: "user", content: text }] };
  if (responseFormat !== undefined) body.response_format = responseFormat;
  return body;
}

const OK_SCHEMA_FORMAT = {
  type: "json_schema",
  json_schema: { name: "out", schema: { type: "object", properties: { ok: { type: "boolean" } } } },
};

/** Text inside every `<system-reminder>` block of a Kiro payload. */
function kiroReminders(payload: unknown): string {
  const blocks: string[] = [];
  for (const text of stringsOf(payload)) {
    for (const match of text.matchAll(/<system-reminder>([\s\S]*?)<\/system-reminder>/g)) {
      blocks.push(match[1]);
    }
  }
  return blocks.join("\n");
}

function assertKiroGuidanceOnce(out: Json, marker: string, label: string, extra: string[] = []) {
  const all = stringsOf(out).join("\n");
  assert.equal(countOf(all, marker), 1, `${label}: guidance appears exactly once`);
  const reminders = kiroReminders(out);
  assert.equal(countOf(reminders, marker), 1, `${label}: guidance is inside <system-reminder>`);
  for (const needle of extra) assert.ok(reminders.includes(needle), `${label}: carries ${needle}`);
  assert.equal(keysOf(out).has("response_format"), false, `${label}: no response_format`);
  assert.deepEqual(findLeakedInternalKeys(out), [], `${label}: zero _omniroute keys`);
}

function assertNoKiroGuidance(out: Json, label: string) {
  const all = stringsOf(out).join("\n");
  for (const marker of OUR_MARKERS) {
    assert.equal(countOf(all, marker), 0, `${label}: no "${marker}"`);
  }
  assert.equal(keysOf(out).has("response_format"), false, `${label}: no response_format`);
  assert.deepEqual(findLeakedInternalKeys(out), [], `${label}: zero _omniroute keys`);
}

/** Run both Kiro paths on a caller body, checking neither mutates it. */
function bothKiroPaths(body: Json, check: (out: Json, label: string) => void, label: string) {
  const frozen = deepFreeze(structuredClone(body));
  check(kiroDirect(frozen), `${label}/direct`);
  const routedInput = structuredClone(body);
  const snapshot = structuredClone(routedInput);
  check(kiroRouted(routedInput), `${label}/routed`);
  assert.deepEqual(routedInput.messages, snapshot.messages, `${label}/routed: messages untouched`);
  assert.deepEqual(
    routedInput.response_format,
    snapshot.response_format,
    `${label}/routed: response_format untouched`
  );
}

// ---------------------------------------------------------------------------
// R12-P2-2: Kiro inlines portable response formats exactly once
// ---------------------------------------------------------------------------

for (const [field, schema] of [
  ["responseSchema", OBJECT_RESPONSE_SCHEMA],
  ["responseJsonSchema", OBJECT_RESPONSE_JSON_SCHEMA],
] as Array<[string, Json]>) {
  for (const system of ["none", "string", "array"] as SystemVariant[]) {
    test(`R12-P2-2 /v1beta object-root ${field} (system: ${system}) reaches Kiro once`, () => {
      const body = v1betaFormatBody(
        { responseMimeType: "application/json", [field]: schema },
        "Judge this.",
        system
      );
      assert.equal(
        body.response_format?.type,
        "json_schema",
        "ingress maps a portable json_schema"
      );
      bothKiroPaths(
        body,
        (out, label) => {
          assertKiroGuidanceOnce(out, SCHEMA_MARKER, label, ["verdict_code", "score_num"]);
          if (system !== "none")
            assert.ok(kiroReminders(out).includes("Be terse."), `${label}: system kept`);
        },
        `${field}/${system}`
      );
    });
  }
}

test("R12-P2-2 /v1beta MIME-only application/json with a json-mentioning prompt gets JSON mode on Kiro", () => {
  for (const system of ["none", "string", "array"] as SystemVariant[]) {
    const body = v1betaFormatBody(
      { responseMimeType: "application/json" },
      "Summarize this json file",
      system
    );
    assert.equal(body.response_format?.type, "json_object");
    bothKiroPaths(
      body,
      (out, label) => assertKiroGuidanceOnce(out, JSON_MODE, label),
      `mime/${system}`
    );
  }
});

test("R12-P2-2 direct OpenAI response_format json_object gets JSON mode on Kiro (with / without json)", () => {
  for (const text of ["Judge this.", "Return json please", "Summarize this json file"]) {
    bothKiroPaths(
      openaiBody({ type: "json_object" }, text),
      (out, label) => assertKiroGuidanceOnce(out, JSON_MODE, label),
      `json_object/${text}`
    );
  }
});

test("R12-P2-2 direct OpenAI response_format json_schema inlines the schema on Kiro once", () => {
  bothKiroPaths(
    openaiBody(OK_SCHEMA_FORMAT),
    (out, label) => assertKiroGuidanceOnce(out, SCHEMA_MARKER, label, ['"ok"', '"boolean"']),
    "json_schema"
  );
  // A flat `response_format.schema` is accepted as well.
  bothKiroPaths(
    openaiBody({
      type: "json_schema",
      schema: { type: "object", properties: { ok: { type: "boolean" } } },
    }),
    (out, label) => assertKiroGuidanceOnce(out, SCHEMA_MARKER, label, ['"ok"']),
    "json_schema/flat"
  );
});

test("R12-P2-2 inlinePortableResponseFormat is opt-in, non-mutating and idempotent", () => {
  const apply = exported(hints, "applyGeminiV1betaHintsForNonGemini");
  const body = deepFreeze(openaiBody({ type: "json_object" }, "Judge this."));
  assert.equal(apply(body), body, "default: no hint → same reference, nothing injected");
  const once = apply(body, { inlinePortableResponseFormat: true }) as Json;
  assert.notEqual(once, body);
  assert.deepEqual(once.messages[0], { role: "system", content: JSON_MODE });
  assert.equal(once.messages[1], body.messages[0], "user message reused, not copied");
  assert.equal(apply(once, { inlinePortableResponseFormat: true }), once, "idempotent");
  const fallback = exported(hints, "applyGeminiResponseFormatFallbackForNonGemini");
  const schemaBody = deepFreeze(openaiBody(OK_SCHEMA_FORMAT));
  const inlined = fallback(schemaBody, { inlinePortableResponseFormat: true }) as Json;
  assert.ok(String(inlined.messages[0].content).startsWith(SCHEMA_MARKER));
  assert.equal(fallback(schemaBody), schemaBody, "fallback default unchanged");
});

// ---------------------------------------------------------------------------
// R12-P2-2: controls
// ---------------------------------------------------------------------------

test("R12-P2-2 control: text / absent response_format and no hint inject nothing on Kiro", () => {
  for (const [label, body] of [
    ["text", openaiBody({ type: "text" }, "Return json please")],
    ["none", openaiBody(undefined, "Return json please")],
    ["null", openaiBody(null, "Judge this.")],
    ["unknown", openaiBody({ type: "xml" }, "Judge this.")],
  ] as Array<[string, Json]>) {
    bothKiroPaths(body, assertNoKiroGuidance, label);
  }
});

test("R12-P2-2 control: non-object-root ARRAY responseSchema still injects guidance once on Kiro", () => {
  const body = v1betaFormatBody({
    responseMimeType: "application/json",
    responseSchema: { type: "ARRAY", items: { type: "STRING" } },
  });
  assert.equal(body.response_format, undefined, "array root has no portable response_format");
  bothKiroPaths(
    body,
    (out, label) => assertKiroGuidanceOnce(out, SCHEMA_MARKER, label, ['"array"']),
    "array"
  );
});

function nonKiroOutputs(body: Json): Array<[string, Json]> {
  return [
    ["openai", egress(FORMATS.OPENAI, "gpt-4o", body)],
    ["responses", egress(FORMATS.OPENAI_RESPONSES, "gpt-4o", body)],
    ["claude", egress(FORMATS.CLAUDE, "claude-sonnet-4-5", body)],
    ["cursor", egress(FORMATS.CURSOR, "gpt-4o", body)],
  ];
}

function geminiFamilyOutputs(body: Json): Array<[string, Json]> {
  return [
    ["gemini", egress(FORMATS.GEMINI, "gemini-2.5-pro", body)],
    ["antigravity", rec(egress(FORMATS.ANTIGRAVITY, "gemini-3-pro-preview", body).request)],
    ["gemini-cli", rec(geminiCliBody(body).request)],
  ];
}

const CLAUDE_OWN_JSON = "You must respond with valid JSON";

test("R12-P2-2 control: OpenAI / Responses / Claude / Cursor keep their response-format handling", () => {
  const portable: Array<[string, Json]> = [
    [
      "v1beta object-root",
      v1betaFormatBody({
        responseMimeType: "application/json",
        responseSchema: OBJECT_RESPONSE_SCHEMA,
      }),
    ],
    [
      "v1beta mime + json prompt",
      v1betaFormatBody({ responseMimeType: "application/json" }, "Summarize this json file"),
    ],
    ["openai json_object", openaiBody({ type: "json_object" }, "Judge this.")],
    ["openai json_object + json", openaiBody({ type: "json_object" }, "Return json please")],
    ["openai json_schema", openaiBody(OK_SCHEMA_FORMAT)],
  ];
  for (const [caseLabel, body] of portable) {
    for (const [target, out] of nonKiroOutputs(deepFreeze(structuredClone(body)))) {
      const label = `${caseLabel}/${target}`;
      const all = stringsOf(out).join("\n");
      for (const marker of OUR_MARKERS) {
        assert.equal(countOf(all, marker), 0, `${label}: no inlined "${marker}"`);
      }
      assert.ok(
        countOf(all, CLAUDE_OWN_JSON) <= 1,
        `${label}: at most one Claude JSON instruction`
      );
      assert.deepEqual(findLeakedInternalKeys(out), [], `${label}: zero _omniroute keys`);
    }
  }

  // MIME-only JSON with no json mention keeps its single existing guidance everywhere,
  // and Claude does not stack its own json_object instruction on top.
  const mimeOnly = v1betaFormatBody({ responseMimeType: "application/json" }, "Judge this.");
  for (const [target, out] of nonKiroOutputs(mimeOnly)) {
    const all = stringsOf(out).join("\n");
    assert.equal(countOf(all, JSON_MODE), 1, `mime-only/${target}: JSON mode once`);
    assert.equal(countOf(all, CLAUDE_OWN_JSON), 0, `mime-only/${target}: no second instruction`);
  }
  bothKiroPaths(
    mimeOnly,
    (out, label) => assertKiroGuidanceOnce(out, JSON_MODE, label),
    "mime-only"
  );
});

test("R12-P2-2 control: Gemini-family targets get zero prompt guidance", () => {
  for (const [caseLabel, body] of [
    [
      "v1beta object-root",
      v1betaFormatBody({
        responseMimeType: "application/json",
        responseSchema: OBJECT_RESPONSE_SCHEMA,
      }),
    ],
    ["v1beta mime-only", v1betaFormatBody({ responseMimeType: "application/json" }, "Judge this.")],
    ["openai json_object", openaiBody({ type: "json_object" }, "Judge this.")],
    ["openai json_schema", openaiBody(OK_SCHEMA_FORMAT)],
  ] as Array<[string, Json]>) {
    for (const [target, out] of geminiFamilyOutputs(body)) {
      const all = stringsOf(out).join("\n");
      for (const marker of OUR_MARKERS) {
        assert.equal(countOf(all, marker), 0, `${caseLabel}/${target}: no "${marker}"`);
      }
      assert.equal(
        rec(out.generationConfig).responseMimeType,
        "application/json",
        `${caseLabel}/${target}: native JSON mode`
      );
      assert.deepEqual(
        findLeakedInternalKeys(out),
        [],
        `${caseLabel}/${target}: zero _omniroute keys`
      );
    }
  }
});
