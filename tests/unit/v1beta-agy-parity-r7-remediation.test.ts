// /v1beta (agy / @google/genai) parity — Round 7 review remediation regressions:
//   - R7-P2-1: a MIME-only `responseMimeType: "application/json"` maps to the portable
//     `response_format: { type: "json_object" }`, which OpenAI Chat / Responses reject
//     (HTTP 400) unless the prompt mentions "json", and which Kiro ignores entirely.
//     When no message text (any role, text parts only — never base64 image / file /
//     audio payloads) mentions "json", every non-Gemini egress receives one concise
//     "Respond ONLY with valid JSON." system instruction (Claude: no duplicate
//     "JSON object" prompt), while Gemini / Antigravity / gemini-cli keep the exact
//     native MIME type with zero injected prompt text.
//   - R7-P2-2: translateRequest applies the /v1beta hints for non-Gemini targets
//     BEFORE normalizeRoles(), so providers / models without a system role (GLM 4.x,
//     ERNIE, DuckDuckGo, ZenMux GLM) get the guidance folded into the single
//     `[System Instructions]` user turn instead of a re-prepended `role: "system"`
//     message, and later hint passes recognize guidance in any role (idempotent).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-v1beta-agy-r7-"));

const { convertGeminiToInternal } =
  await import("../../src/app/api/v1beta/models/[...path]/convertGeminiToInternal.ts");
const { translateChatRequestToGeminiCli } =
  await import("../../open-sse/translator/request/geminiCli.ts");
const { translateRequest } = await import("../../open-sse/translator/index.ts");
const { FORMATS } = await import("../../open-sse/translator/formats.ts");
const { filterToOpenAIFormat } = await import("../../open-sse/translator/helpers/openaiHelper.ts");
const { normalizeRoles } = await import("../../open-sse/services/roleNormalizer.ts");
const hints = await import("../../open-sse/translator/helpers/geminiV1betaHints.ts");
const { openaiToClaudeRequestForAntigravity } =
  await import("../../open-sse/translator/request/openai-to-claude.ts");

type Json = Record<string, unknown>;
type Fn = (...args: unknown[]) => unknown;

// Resolved lazily so a missing export fails the individual test, not the whole file.
const hintFn = (name: string): Fn => {
  const fn = (hints as unknown as Record<string, unknown>)[name];
  assert.equal(typeof fn, "function", `geminiV1betaHints exports ${name}`);
  return fn as Fn;
};
const applyHints = (body: unknown): unknown =>
  (hints.applyGeminiV1betaHintsForNonGemini as (body: unknown) => unknown)(body);

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

const JSON_GUIDANCE = "Respond ONLY with valid JSON.";
const CLAUDE_JSON_OBJECT_PROMPT = /Respond ONLY with a JSON object/;
const PROMPT = "List three colors";
const JSON_PROMPT = "List three colors in JSON";
const SYSTEM_TEXT = "Be terse.";
const JSON_MIMES = ["application/json", "application/json; charset=utf-8"];
const TEXT_MIMES = ["text/plain", "text/plain; charset=utf-8"];

const rec = (value: unknown): Json =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Json) : {};
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const count = (text: string, needle: string): number => text.split(needle).length - 1;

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

function strings(payload: unknown, out: string[] = []): string[] {
  if (typeof payload === "string") out.push(payload);
  else if (Array.isArray(payload)) payload.forEach((item) => strings(item, out));
  else if (payload && typeof payload === "object") {
    for (const value of Object.values(payload)) strings(value, out);
  }
  return out;
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  return list(content)
    .map((part) => rec(part).text)
    .filter((text): text is string => typeof text === "string")
    .join("\n");
}

const byRole = (out: Json, role: string): Json[] =>
  list(out.messages)
    .map(rec)
    .filter((m) => m.role === role);
const roleText = (out: Json, role: string): string =>
  byRole(out, role)
    .map((m) => textOf(m.content))
    .join("\n");

function geminiBody(prompt: string, gc?: Json, opts: { system?: boolean; tools?: Json } = {}) {
  return {
    ...(opts.system ? { systemInstruction: { parts: [{ text: SYSTEM_TEXT }] } } : {}),
    contents: [{ role: "user", parts: [{ text: prompt }] }],
    ...(gc ? { generationConfig: gc } : {}),
    ...(opts.tools ?? {}),
  } as Json;
}

function ingress(body: Json, model = "openai/gpt-4o"): Json {
  return convertGeminiToInternal(body as never, model, false) as Json;
}

function route(target: string, model: string, body: Json, provider: string | null = null): Json {
  return translateRequest(FORMATS.OPENAI, target, model, body, false, null, provider) as Json;
}

type Target = "openai" | "responses" | "claude" | "claude-ag" | "cursor" | "kiro";

function nonGeminiOutputs(body: Json): Array<[Target, Json]> {
  const clone = () => structuredClone(body);
  return [
    ["openai", route(FORMATS.OPENAI, "gpt-4o", clone(), "openai")],
    ["responses", route(FORMATS.OPENAI_RESPONSES, "gpt-4o", clone(), "openai")],
    ["claude", route(FORMATS.CLAUDE, "claude-sonnet-4-5", clone(), "claude")],
    ["claude-ag", openaiToClaudeRequestForAntigravity("claude-sonnet-4-5", clone(), false) as Json],
    ["cursor", route(FORMATS.CURSOR, "gpt-4o", clone(), "cursor")],
    ["kiro", route(FORMATS.KIRO, "claude-sonnet-4-5", clone(), "kiro")],
  ];
}

/** The system-level text each target carries (where format guidance must land). */
function systemText(target: Target, out: Json): string {
  switch (target) {
    case "openai":
      return roleText(out, "system");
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
  const cli = (routed: Json) =>
    rec(translateChatRequestToGeminiCli({ ...routed, model: "gemini-3-pro-preview" }).body);
  return [
    ["gemini", route(FORMATS.GEMINI, "gemini-2.5-pro", structuredClone(body), "gemini")],
    [
      "antigravity",
      rec(
        route(FORMATS.ANTIGRAVITY, "gemini-3-pro-preview", structuredClone(body), "antigravity")
          .request
      ),
    ],
    [
      "gemini-cli",
      rec(
        cli(route("gemini-cli", "gemini-3-pro-preview", structuredClone(body), "gemini-cli"))
          .request
      ),
    ],
  ];
}

/** Gemini family (routed through translateRequest): exact native response fields and a
 *  prompt byte-identical to the same request without any generationConfig. */
function assertGeminiVerbatim(raw: Json, expected: Json, label: string): void {
  const baseline = new Map(geminiRequests(ingress({ ...raw, generationConfig: undefined })));
  for (const [target, request] of geminiRequests(ingress(raw))) {
    const gc = rec(request.generationConfig);
    for (const [key, value] of Object.entries(expected)) {
      assert.deepEqual(gc[key], value, `${target}/${label}: verbatim ${key}`);
    }
    const texts = geminiTexts(request);
    assert.deepEqual(texts, geminiTexts(baseline.get(target) ?? {}), `${target}/${label}: no text`);
    assert.ok(!texts.some((t) => t.includes(JSON_GUIDANCE)), `${target}/${label}: no guidance`);
  }
}

/** Run `fn(body)` and assert it never mutates the caller's body or messages array. */
function assertUnmutated(body: Json, label: string, fn: (body: Json) => unknown): void {
  const snapshot = structuredClone(body);
  const messages = body.messages;
  fn(body);
  assert.deepEqual(body, snapshot, `${label}: caller body untouched`);
  assert.equal(body.messages, messages, `${label}: caller messages array kept`);
}

// ---------------------------------------------------------------------------
// R7-P2-1: MIME-only application/json without "json" in the prompt
// ---------------------------------------------------------------------------

test("R7-P2-1 exports one concise JSON-mode guidance (never claims a JSON object)", () => {
  assert.equal(hints.GEMINI_JSON_MODE_GUIDANCE, JSON_GUIDANCE);
});

for (const mime of JSON_MIMES) {
  test(`R7-P2-1 mime-only ${mime}: ingress keeps messages untouched`, () => {
    const body = ingress(geminiBody(PROMPT, { responseMimeType: mime }));
    const plain = ingress(geminiBody(PROMPT));
    assert.deepEqual(body.response_format, { type: "json_object" });
    assert.deepEqual(body._omnirouteGeminiResponseFormat, { responseMimeType: mime });
    assert.deepEqual(body.messages, plain.messages, "ingress never injects prompt text");
  });

  test(`R7-P2-1 mime-only ${mime}: every non-Gemini target gets JSON guidance`, () => {
    const body = ingress(geminiBody(PROMPT, { responseMimeType: mime }));
    for (const [target, out] of nonGeminiOutputs(body)) {
      const where = `${target}/${mime}`;
      const text = systemText(target, out);
      assert.match(text, /json/i, `${where}: system slot mentions json`);
      assert.equal(count(text, JSON_GUIDANCE), 1, `${where}: guidance exactly once`);
      assert.doesNotMatch(text, /JSON object/i, `${where}: never "JSON object"`);
      assert.deepEqual(findLeakedInternalKeys(out), [], `${where}: leaked internal keys`);
    }
    const outputs = new Map(nonGeminiOutputs(body));
    const openai = outputs.get("openai") ?? {};
    assert.deepEqual(openai.response_format, { type: "json_object" }, "openai json_object kept");
    assert.equal(byRole(openai, "system").length, 1, "openai: one system message");
    assert.equal(rec(list(openai.messages)[0]).role, "system", "openai: system first");
    const responses = outputs.get("responses") ?? {};
    assert.deepEqual(rec(responses.text).format, { type: "json_object" }, "responses format kept");
    assert.match(String(responses.instructions), /json/i, "responses instructions mention json");
    const kiro = outputs.get("kiro") ?? {};
    const kiroUser = strings(kiro).filter((t) => t.includes(PROMPT));
    assert.ok(
      kiroUser.some((t) => t.includes(JSON_GUIDANCE)),
      "kiro user turn carries the guidance"
    );
  });

  test(`R7-P2-1 mime-only ${mime}: Claude carries one concise JSON instruction`, () => {
    const body = ingress(geminiBody(PROMPT, { responseMimeType: mime }));
    const outputs = new Map(nonGeminiOutputs(body));
    for (const target of ["claude", "claude-ag"] as const) {
      const text = systemText(target, outputs.get(target) ?? {});
      assert.equal(count(text, JSON_GUIDANCE), 1, `${target}: concise instruction once`);
      assert.doesNotMatch(text, CLAUDE_JSON_OBJECT_PROMPT, `${target}: no duplicate JSON prompt`);
      assert.equal(text.match(/json/gi)?.length, 1, `${target}: a single JSON instruction`);
    }
  });

  test(`R7-P2-1 mime-only ${mime}: translators never mutate the caller's body`, () => {
    const body = ingress(geminiBody(PROMPT, { responseMimeType: mime }));
    assertUnmutated(body, "openai", (b) => route(FORMATS.OPENAI, "gpt-4o", b, "openai"));
    assertUnmutated(body, "responses", (b) =>
      route(FORMATS.OPENAI_RESPONSES, "gpt-4o", b, "openai")
    );
    assertUnmutated(body, "claude", (b) => route(FORMATS.CLAUDE, "claude-sonnet-4-5", b, "claude"));
    assertUnmutated(body, "claude-ag", (b) =>
      openaiToClaudeRequestForAntigravity("claude-sonnet-4-5", b, false)
    );
    assertUnmutated(body, "cursor", (b) => route(FORMATS.CURSOR, "gpt-4o", b, "cursor"));
    assertUnmutated(body, "kiro", (b) => route(FORMATS.KIRO, "claude-sonnet-4-5", b, "kiro"));
  });

  test(`R7-P2-1 mime-only ${mime} + systemInstruction: one system slot on every target`, () => {
    const body = ingress(geminiBody(PROMPT, { responseMimeType: mime }, { system: true }));
    for (const [target, out] of nonGeminiOutputs(body)) {
      const text = systemText(target, out);
      assert.ok(text.includes(SYSTEM_TEXT), `${target}: original system text kept`);
      assert.equal(count(text, JSON_GUIDANCE), 1, `${target}: guidance exactly once`);
      assert.doesNotMatch(text, CLAUDE_JSON_OBJECT_PROMPT, `${target}: no JSON object prompt`);
      if (target === "cursor") assert.equal(count(text, "[System Instructions]"), 1);
    }
    const outputs = new Map(nonGeminiOutputs(body));
    const openai = outputs.get("openai") ?? {};
    assert.equal(byRole(openai, "system").length, 1, "openai: single system message");
    assert.ok(roleText(openai, "system").startsWith(`${SYSTEM_TEXT}\n\n${JSON_GUIDANCE}`));
    assert.ok(String(outputs.get("responses")?.instructions).startsWith(SYSTEM_TEXT));
  });

  test(`R7-P2-1 mime-only ${mime}: Gemini / Antigravity / gemini-cli verbatim, no text`, () => {
    assertGeminiVerbatim(
      geminiBody(PROMPT, { responseMimeType: mime }),
      {
        responseMimeType: mime,
      },
      mime
    );
    assertGeminiVerbatim(
      geminiBody(PROMPT, { responseMimeType: mime }, { system: true }),
      { responseMimeType: mime },
      `${mime}+system`
    );
  });
}

// ---------------------------------------------------------------------------
// R7-P2-1 controls
// ---------------------------------------------------------------------------

for (const mime of JSON_MIMES) {
  test(`R7-P2-1 control ${mime}: a prompt already mentioning JSON gets no extra guidance`, () => {
    const body = ingress(geminiBody(JSON_PROMPT, { responseMimeType: mime }));
    const outputs = new Map(nonGeminiOutputs(body));
    const openai = outputs.get("openai") ?? {};
    assert.equal(byRole(openai, "system").length, 0, "openai: no system message");
    assert.deepEqual(openai.response_format, { type: "json_object" });
    assert.equal(outputs.get("responses")?.instructions, "", "responses: empty instructions");
    for (const target of ["claude", "claude-ag"] as const) {
      const text = systemText(target, outputs.get(target) ?? {});
      assert.equal(text.match(CLAUDE_JSON_OBJECT_PROMPT)?.length, 1, `${target}: standard once`);
      assert.ok(!text.includes(JSON_GUIDANCE), `${target}: no extra guidance`);
    }
    for (const [target, out] of outputs) {
      // R12-P2-2: Kiro drops response_format, so it always gets JSON mode inlined (once).
      const expected = target === "kiro" ? 1 : 0;
      const hits = strings(out).reduce((n, t) => n + count(t, JSON_GUIDANCE), 0);
      assert.equal(hits, expected, `${target}: guidance count`);
      assert.deepEqual(findLeakedInternalKeys(out), [], `${target}: leaked internal keys`);
    }
  });
}

for (const mime of TEXT_MIMES) {
  test(`R7-P2-1 control ${mime}: text/plain gets no JSON guidance`, () => {
    const body = ingress(geminiBody(PROMPT, { responseMimeType: mime }));
    assert.deepEqual(body.response_format, { type: "text" });
    for (const [target, out] of nonGeminiOutputs(body)) {
      assert.ok(!strings(out).some((t) => t.includes(JSON_GUIDANCE)), `${target}: no guidance`);
      assert.deepEqual(findLeakedInternalKeys(out), [], `${target}: leaked internal keys`);
    }
    const openai = route(FORMATS.OPENAI, "gpt-4o", structuredClone(body), "openai");
    assert.equal(byRole(openai, "system").length, 0);
    assertGeminiVerbatim(
      geminiBody(PROMPT, { responseMimeType: mime }),
      {
        responseMimeType: mime,
      },
      mime
    );
  });
}

const JSON_MODE_HINT: Json = {
  response_format: { type: "json_object" },
  _omnirouteGeminiResponseFormat: { responseMimeType: "application/json" },
};

function jsonModeBody(messages: unknown[]): Json {
  return { messages, ...structuredClone(JSON_MODE_HINT) };
}

const MENTION_SHAPES: Array<[string, Json]> = [
  ["system string", { role: "system", content: "Reply in json." }],
  ["system text part", { role: "system", content: [{ type: "text", text: "Use JSON." }] }],
  ["developer string", { role: "developer", content: "Format: JSON" }],
  ["developer input_text", { role: "developer", content: [{ type: "input_text", text: "json" }] }],
  ["user text part", { role: "user", content: [{ type: "text", text: "as Json please" }] }],
  ["user input_text", { role: "user", content: [{ type: "input_text", text: "JSON only" }] }],
  ["assistant string", { role: "assistant", content: "Here is the JSON you asked for." }],
  [
    "assistant output_text",
    { role: "assistant", content: [{ type: "output_text", text: "json" }] },
  ],
  ["tool string", { role: "tool", tool_call_id: "c1", content: '{"format":"json"}' }],
  [
    "tool text part",
    { role: "tool", tool_call_id: "c1", content: [{ type: "text", text: "JSON" }] },
  ],
];

test("R7-P2-1 control: a json mention in ANY role / text part suppresses the guidance", () => {
  for (const [label, message] of MENTION_SHAPES) {
    const body = jsonModeBody([message, { role: "user", content: PROMPT }]);
    assert.equal(applyHints(body), body, `${label}: body returned unchanged`);
    assert.equal(hintFn("messagesMentionJson")(body.messages), true, `${label}: mentions json`);
  }
  const bare = jsonModeBody([{ role: "user", content: PROMPT }]);
  assert.equal(hintFn("messagesMentionJson")(bare.messages), false);
  const injected = rec(applyHints(bare));
  assert.notEqual(injected, bare, "guidance added when nothing mentions json");
  assert.deepEqual(rec(list(injected.messages)[0]), { role: "system", content: JSON_GUIDANCE });
  assert.equal(applyHints(injected), injected, "second pass is a no-op");
});

const BINARY_PARTS: Array<[string, Json]> = [
  ["image_url", { type: "image_url", image_url: { url: "data:image/png;base64,JSONjsonAAAA" } }],
  [
    "file",
    {
      type: "file",
      file: { filename: "data.json", file_data: "data:application/json;base64,eyJqc29uIjoxfQ==" },
    },
  ],
  [
    "input_audio",
    { type: "input_audio", input_audio: { data: "SlNPTmpzb24JSONjson", format: "wav" } },
  ],
  ["audio_url", { type: "audio_url", audio_url: { url: "data:audio/json;base64,json" } }],
  ["document", { type: "document", source: { type: "base64", data: "JSON", media_type: "json" } }],
];

test("R7-P2-1 control: base64 image / file / audio payloads never suppress the guidance", () => {
  for (const [label, part] of BINARY_PARTS) {
    const messages = [{ role: "user", content: [{ type: "text", text: PROMPT }, part] }];
    assert.equal(hintFn("messagesMentionJson")(messages), false, `${label}: not a mention`);
    const body = jsonModeBody(messages);
    const out = rec(applyHints(body));
    assert.equal(roleText(out, "system"), JSON_GUIDANCE, `${label}: guidance injected`);
    const openai = route(FORMATS.OPENAI, "gpt-4o", structuredClone(body), "openai");
    assert.equal(roleText(openai, "system"), JSON_GUIDANCE, `${label}: openai guidance`);
  }
});

test("R7-P2-1 helpers: messagesContainGuidance scans every role, text parts only", () => {
  const contains = hintFn("messagesContainGuidance");
  const g = "GUIDE-42";
  for (const role of ["system", "developer", "user", "assistant", "tool"]) {
    assert.equal(contains([{ role, content: `x ${g} y` }], g), true, `${role} string`);
    assert.equal(contains([{ role, content: [{ type: "text", text: g }] }], g), true, role);
  }
  assert.equal(contains([{ role: "user", content: [{ type: "input_text", text: g }] }], g), true);
  assert.equal(contains([{ role: "user", content: [{ type: "output_text", text: g }] }], g), true);
  assert.equal(contains([{ role: "user", content: [{ type: "image_url", text: g }] }], g), false);
  assert.equal(contains([{ role: "user", content: "other" }], g), false);
  assert.equal(contains(undefined, g), false);
  assert.equal(hintFn("messagesMentionJson")(null), false);
});

// ---------------------------------------------------------------------------
// R7-P2-2: no-system-role targets fold every hint into the user turn
// ---------------------------------------------------------------------------

const NO_SYSTEM_ROLE_TARGETS: Array<[string, string]> = [
  ["nvidia", "glm-4-plus"],
  ["baidu", "ernie-4.0"],
  ["duckduckgo-web", "gpt-4o-mini"],
  ["zenmux", "z-ai/glm-5.2"],
];

const ARRAY_GC: Json = {
  responseMimeType: "application/json",
  responseSchema: { type: "ARRAY", items: { type: "STRING" } },
};
const ENUM_GC: Json = {
  responseMimeType: "text/x.enum",
  responseSchema: { type: "STRING", enum: ["positive", "negative"] },
};
const JSON_GC: Json = { responseMimeType: "application/json" };

type FoldCase = { name: string; gc: Json; system: boolean; words: RegExp[]; format?: Json };
const FOLD_CASES: FoldCase[] = [
  { name: "ARRAY + systemInstruction", gc: ARRAY_GC, system: true, words: [/"array"/, /"string"/] },
  { name: "text/x.enum", gc: ENUM_GC, system: false, words: [/positive/, /negative/] },
  {
    name: "mime-only application/json",
    gc: JSON_GC,
    system: false,
    words: [/Respond ONLY with valid JSON\./],
    format: { type: "json_object" },
  },
];

/** Exactly one folded `[System Instructions]` user turn and zero system messages. */
function assertFolded(out: Json, c: FoldCase, where: string): string {
  assert.equal(byRole(out, "system").length, 0, `${where}: zero role:"system" messages`);
  assert.equal(byRole(out, "developer").length, 0, `${where}: zero developer messages`);
  const user = roleText(out, "user");
  assert.equal(count(user, "[System Instructions]"), 1, `${where}: one [System Instructions]`);
  assert.equal(count(user, "[User Message]"), 1, `${where}: one [User Message]`);
  assert.ok(user.includes(PROMPT), `${where}: user prompt kept`);
  for (const word of c.words) assert.match(user, word, `${where}: guidance mentions ${word}`);
  if (c.system) assert.ok(user.includes(SYSTEM_TEXT), `${where}: systemInstruction kept`);
  assert.deepEqual(findLeakedInternalKeys(out), [], `${where}: leaked internal keys`);
  return user;
}

for (const [provider, model] of NO_SYSTEM_ROLE_TARGETS) {
  for (const c of FOLD_CASES) {
    test(`R7-P2-2 ${provider}/${model} ${c.name}: guidance folded into the user turn`, () => {
      const body = ingress(geminiBody(PROMPT, c.gc, { system: c.system }));
      let out: Json = {};
      assertUnmutated(body, `${provider}/${c.name}`, (b) => {
        out = route(FORMATS.OPENAI, model, b, provider);
      });
      const user = assertFolded(out, c, `${provider}/${c.name}`);
      if (c.format) assert.deepEqual(out.response_format, c.format, "portable format kept");
      if (c.system) {
        const sys = user.indexOf(SYSTEM_TEXT);
        assert.ok(sys > 0 && sys < user.indexOf('"array"'), "system text precedes guidance");
      }
    });
  }
}

test("R7-P2-2 hint passes after normalizeRoles() are idempotent (any role)", () => {
  for (const [provider, model] of NO_SYSTEM_ROLE_TARGETS) {
    for (const c of FOLD_CASES) {
      const where = `${provider}/${c.name}`;
      const body = ingress(geminiBody(PROMPT, c.gc, { system: c.system }));
      const hinted = rec(applyHints(body));
      const folded: Json = {
        ...hinted,
        messages: normalizeRoles(hinted.messages, provider, model, FORMATS.OPENAI),
      };
      assert.equal(byRole(folded, "system").length, 0, `${where}: folded`);
      assert.ok(folded._omnirouteGeminiResponseFormat, `${where}: hint still attached`);
      assert.equal(applyHints(folded), folded, `${where}: re-applying hints is a no-op`);
      const filtered = filterToOpenAIFormat({ ...folded }) as Json;
      assertFolded(filtered, c, `${where} filterToOpenAIFormat`);
      for (const word of c.words) {
        const user = roleText(filtered, "user");
        assert.equal(user.match(new RegExp(word, "g"))?.length, 1, `${where}: ${word} once`);
      }
    }
  }
});

const ALLOWLIST_TOOLS: Json = {
  tools: [
    {
      functionDeclarations: ["tool_a", "tool_b", "tool_c"].map((name) => ({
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

test("R7-P2-2 allowlist + ARRAY schema on nvidia/glm-4-plus: filtered tools, folded guidance", () => {
  const body = ingress(geminiBody(PROMPT, ARRAY_GC, { system: true, tools: ALLOWLIST_TOOLS }));
  let out: Json = {};
  assertUnmutated(body, "allowlist", (b) => {
    out = route(FORMATS.OPENAI, "glm-4-plus", b, "nvidia");
  });
  assertFolded(out, FOLD_CASES[0], "allowlist");
  const names = list(out.tools).map((t) => rec(rec(t).function).name);
  assert.deepEqual(names, ["tool_a", "tool_b"], "only allowed tools");
  assert.ok(!/\btool_c\b/.test(JSON.stringify(out)), "tool_c never leaks");
  assert.equal(list(body.tools).length, 3, "caller tools untouched");
});

// ---------------------------------------------------------------------------
// R7-P2-2 controls
// ---------------------------------------------------------------------------

test("R7-P2-2 control: standard OpenAI keeps a real system message", () => {
  for (const c of FOLD_CASES) {
    const body = ingress(geminiBody(PROMPT, c.gc, { system: true }));
    const out = route(FORMATS.OPENAI, "gpt-4o", body, "openai");
    assert.equal(byRole(out, "system").length, 1, `${c.name}: one system message`);
    assert.equal(rec(list(out.messages)[0]).role, "system", `${c.name}: system first`);
    const sys = roleText(out, "system");
    assert.ok(sys.startsWith(SYSTEM_TEXT), `${c.name}: original system text leads`);
    for (const word of c.words) assert.match(sys, word, `${c.name}: guidance in system`);
    assert.ok(!roleText(out, "user").includes("[System Instructions]"), `${c.name}: not folded`);
    assert.deepEqual(findLeakedInternalKeys(out), []);
  }
});

test("R7-P2-2 isGeminiFamilyTargetFormat classifies target formats", () => {
  const isGemini = hintFn("isGeminiFamilyTargetFormat");
  for (const format of [FORMATS.GEMINI, FORMATS.ANTIGRAVITY, "gemini-cli"]) {
    assert.equal(isGemini(format), true, String(format));
  }
  for (const format of [
    FORMATS.OPENAI,
    FORMATS.OPENAI_RESPONSES,
    FORMATS.CLAUDE,
    FORMATS.CURSOR,
    FORMATS.KIRO,
    undefined,
    null,
    42,
  ]) {
    assert.equal(isGemini(format), false, String(format));
  }
});

test("R7-P2-2 control: Gemini-family targets via translateRequest get zero prompt text", () => {
  for (const c of FOLD_CASES) {
    const expected: Json = { responseMimeType: c.gc.responseMimeType };
    if (c.gc.responseSchema !== undefined) expected.responseSchema = c.gc.responseSchema;
    assertGeminiVerbatim(geminiBody(PROMPT, c.gc, { system: c.system }), expected, c.name);
  }
});
