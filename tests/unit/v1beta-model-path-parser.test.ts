// /v1beta/models/[...path] hardening (agy / @google/genai compatibility):
//   1. parseV1BetaModelPath — leading `models/` stripping, multi-segment ids, colons in
//      model ids, action split, 501 for unimplemented RPCs, encoded/unsafe segments.
//   2. detectFormatFromEndpoint — the /v1beta branch wins over /antigravity,
//      /responses and /messages segments inside a model id.
//   3. v1betaGeminiGenerateSchema — null-safe numeric coercion, string or object
//      systemInstruction / system_instruction, nullish fields, catchall passthrough.
//   4. bodySizeGuard — /api/v1beta/models gets the 50 MB LLM API limit.
import test from "node:test";
import assert from "node:assert/strict";

const { parseV1BetaModelPath } =
  await import("../../src/app/api/v1beta/models/[...path]/parseV1BetaModelPath.ts");
const { detectFormatFromEndpoint, detectFormatFromUrl } =
  await import("../../open-sse/services/provider.ts");
const { v1betaGeminiGenerateSchema } =
  await import("../../src/shared/validation/schemas/gemini.ts");
const { getBodySizeLimit, MAX_BODY_BYTES_LLM_API } =
  await import("../../src/shared/middleware/bodySizeGuard.ts");

function ok(segments: unknown) {
  const result = parseV1BetaModelPath(segments);
  assert.equal(
    result.ok,
    true,
    `expected ok for ${JSON.stringify(segments)}: ${JSON.stringify(result)}`
  );
  return result as { ok: true; model: string; action: string; stream: boolean };
}

function fail(segments: unknown, status = 400) {
  const result = parseV1BetaModelPath(segments);
  assert.equal(result.ok, false, `expected failure for ${JSON.stringify(segments)}`);
  assert.equal((result as { status: number }).status, status, JSON.stringify(segments));
  assert.equal(typeof (result as { message: string }).message, "string");
  return result;
}

// ---------------------------------------------------------------------------
// 1. Path parser
// ---------------------------------------------------------------------------

test("single-segment model with :generateContent is non-streaming", () => {
  assert.deepEqual(ok(["gemini-2.5-pro:generateContent"]), {
    ok: true,
    model: "gemini-2.5-pro",
    action: "generateContent",
    stream: false,
  });
});

test("provider/model with :streamGenerateContent is streaming", () => {
  assert.deepEqual(ok(["antigravity", "gemini-3-pro-preview:streamGenerateContent"]), {
    ok: true,
    model: "antigravity/gemini-3-pro-preview",
    action: "streamGenerateContent",
    stream: true,
  });
});

test("leading models/ segments are stripped (single, double, triple)", () => {
  assert.equal(
    ok(["models", "antigravity", "gemini-3-pro:generateContent"]).model,
    "antigravity/gemini-3-pro"
  );
  assert.equal(
    ok(["models", "models", "antigravity", "gemini-3-pro:streamGenerateContent"]).model,
    "antigravity/gemini-3-pro"
  );
  assert.equal(
    ok(["models", "models", "models", "gemini_cli", "gemini-3-flash:generateContent"]).model,
    "gemini_cli/gemini-3-flash"
  );
  assert.equal(ok(["models", "gemini-2.5-flash:generateContent"]).model, "gemini-2.5-flash");
});

test("non-leading models segments are part of the model id", () => {
  assert.equal(
    ok(["g4f-gemini", "models", "gemini-2.5-pro:generateContent"]).model,
    "g4f-gemini/models/gemini-2.5-pro"
  );
  assert.equal(
    ok(["fireworks", "accounts", "fireworks", "models", "llama-v3p1-70b-instruct:generateContent"])
      .model,
    "fireworks/accounts/fireworks/models/llama-v3p1-70b-instruct"
  );
  assert.equal(
    ok(["models", "fireworks", "accounts", "fireworks", "models", "x:generateContent"]).model,
    "fireworks/accounts/fireworks/models/x"
  );
});

test("multi-segment provider/org/model ids are joined", () => {
  assert.equal(
    ok(["openrouter", "google", "gemini-2.5-pro:streamGenerateContent"]).model,
    "openrouter/google/gemini-2.5-pro"
  );
});

test("the action splits on the LAST colon of the last segment only", () => {
  const free = ok(["openrouter", "google", "gemini-2.5-pro:free:streamGenerateContent"]);
  assert.equal(free.model, "openrouter/google/gemini-2.5-pro:free");
  assert.equal(free.stream, true);
  const ollama = ok(["ollama", "llama3:8b:generateContent"]);
  assert.equal(ollama.model, "ollama/llama3:8b");
  assert.equal(ollama.stream, false);
  // A colon in an earlier segment is left alone.
  assert.equal(ok(["ns:org", "model:generateContent"]).model, "ns:org/model");
});

test("percent-encoded but safe characters are decoded", () => {
  assert.equal(
    ok(["openrouter", "google%40v1", "m%3Afree:generateContent"]).model,
    "openrouter/google@v1/m:free"
  );
});

test("known but unimplemented Gemini RPCs return 501", () => {
  for (const action of [
    "countTokens",
    "embedContent",
    "batchEmbedContents",
    "predict",
    "predictLongRunning",
  ]) {
    const result = fail([`gemini-2.5-pro:${action}`], 501);
    assert.match((result as { message: string }).message, new RegExp(action));
  }
});

test("unknown or missing actions return 400", () => {
  fail(["gemini-2.5-pro:doSomething"]);
  fail(["gemini-2.5-pro"]);
  fail(["gemini-2.5-pro:"]);
  fail(["antigravity", "gemini-3-pro"]);
  fail(["gemini-2.5-pro:GenerateContent"]);
});

test("empty model / empty segments / missing segments return 400", () => {
  fail([]);
  fail(undefined);
  fail("gemini:generateContent");
  fail(["antigravity", ":generateContent"]);
  fail([":generateContent"]);
  fail(["models:generateContent"]);
  fail(["models", ":streamGenerateContent"]);
  fail(["antigravity", "", "gemini:generateContent"]);
  fail(["antigravity", "   ", "gemini:generateContent"]);
  fail(["antigravity", 42, "gemini:generateContent"]);
});

test("invalid percent-encoding returns 400 instead of throwing", () => {
  fail(["%E0%A4%A:generateContent"]);
  fail(["antigravity", "%E0%A4%A", "gemini:generateContent"]);
  fail(["gemini%:generateContent"]);
});

test("unsafe syntax is rejected BEFORE decoding", () => {
  for (const raw of ["%2e%2e", "%2E", "a%2fb", "a%2Fb", "a%5cb", "a%23b", "a%3fb", "a%00b"]) {
    fail(["antigravity", raw, "gemini:generateContent"]);
    fail([`${raw}:generateContent`]);
  }
  for (const raw of ["a?b", "a#b", "a\\b"]) {
    fail(["antigravity", `${raw}:generateContent`]);
  }
});

test("control characters (raw or decoded) are rejected", () => {
  fail(["antigravity", "gem\u0001ini:generateContent"]);
  fail(["antigravity", "gem\nini:generateContent"]);
  fail(["antigravity", "gem%0Aini:generateContent"]);
  fail(["antigravity", "gem%1Fini:generateContent"]);
});

test("decoded dot segments and separators are rejected", () => {
  fail([".", "gemini:generateContent"]);
  fail(["..", "gemini:generateContent"]);
  fail(["antigravity", "..:generateContent"]);
  // %2e is caught pre-decode; a literal dot segment is caught post-decode.
  fail(["antigravity", "..", "gemini:generateContent"]);
  // Double-encoded slash decodes to "%2f" text — still unsafe syntax for the model id.
  fail(["antigravity", "a%252fb:generateContent"]);
});

// ---------------------------------------------------------------------------
// 2. Format-detection precedence
// ---------------------------------------------------------------------------

const converted = { model: "x", messages: [{ role: "user", content: "hi" }], max_tokens: 64 };

test("/v1beta wins over an antigravity segment in the model id", () => {
  for (const path of [
    "/v1beta/models/antigravity/gemini-3-pro:streamGenerateContent",
    "/v1beta/models/models/antigravity/gemini-3-pro:generateContent",
    "/api/v1beta/models/antigravity:generateContent",
  ]) {
    assert.equal(detectFormatFromEndpoint(converted, path), "openai", path);
  }
  assert.equal(
    detectFormatFromUrl(
      converted,
      "http://localhost:20128/v1beta/models/antigravity/gemini-3-pro:streamGenerateContent?alt=sse"
    ),
    "openai"
  );
});

test("/v1beta wins over responses/messages segments in the model id", () => {
  assert.equal(
    detectFormatFromEndpoint(converted, "/v1beta/models/acme/responses/m:generateContent"),
    "openai"
  );
  assert.equal(
    detectFormatFromEndpoint(converted, "/v1beta/models/acme/messages:generateContent"),
    "openai"
  );
});

test("non-v1beta antigravity/responses/messages endpoints are unchanged", () => {
  assert.equal(detectFormatFromEndpoint({ request: {} }, "/v1/antigravity"), "antigravity");
  assert.equal(detectFormatFromEndpoint({ input: "hi" }, "/v1/responses"), "openai-responses");
  assert.equal(detectFormatFromEndpoint(converted, "/v1/messages"), "claude");
});

test("a raw gemini body on /v1beta still falls through to body detection", () => {
  const raw = { contents: [{ role: "user", parts: [{ text: "hi" }] }] };
  assert.equal(
    detectFormatFromEndpoint(raw, "/v1beta/models/gemini-2.5-pro:generateContent"),
    "gemini"
  );
});

// ---------------------------------------------------------------------------
// 3. Schema hardening
// ---------------------------------------------------------------------------

const contents = [{ role: "user", parts: [{ text: "hi" }] }];

function parse(body: unknown) {
  return v1betaGeminiGenerateSchema.safeParse(body);
}

test("null generationConfig numbers are treated as unset (not coerced to 0)", () => {
  const result = parse({
    contents,
    generationConfig: { maxOutputTokens: null, temperature: null, topP: null },
  });
  assert.equal(result.success, true);
  const gc = result.data!.generationConfig as Record<string, unknown>;
  assert.equal(gc.maxOutputTokens, undefined);
  assert.equal(gc.temperature, undefined);
  assert.equal(gc.topP, undefined);
});

test("finite numbers and numeric strings are accepted", () => {
  const result = parse({
    contents,
    generationConfig: { maxOutputTokens: "2048", temperature: "0.7", topP: 0.9 },
  });
  assert.equal(result.success, true);
  const gc = result.data!.generationConfig as Record<string, unknown>;
  assert.equal(gc.maxOutputTokens, 2048);
  assert.equal(gc.temperature, 0.7);
  assert.equal(gc.topP, 0.9);
});

test("booleans, empty/whitespace strings, NaN and Infinity are rejected", () => {
  for (const bad of [true, false, "", "   ", "abc", Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.equal(
      parse({ contents, generationConfig: { temperature: bad } }).success,
      false,
      String(bad)
    );
    assert.equal(parse({ contents, generationConfig: { topP: bad } }).success, false, String(bad));
  }
});

test("maxOutputTokens must be an integer >= 1 when present", () => {
  assert.equal(parse({ contents, generationConfig: { maxOutputTokens: 0 } }).success, false);
  assert.equal(parse({ contents, generationConfig: { maxOutputTokens: 1.5 } }).success, false);
  assert.equal(parse({ contents, generationConfig: { maxOutputTokens: -4 } }).success, false);
  assert.equal(parse({ contents, generationConfig: { maxOutputTokens: 1 } }).success, true);
});

test("systemInstruction and system_instruction accept a string or a content object", () => {
  assert.equal(parse({ systemInstruction: "be brief" }).success, true);
  assert.equal(parse({ system_instruction: "be brief" }).success, true);
  assert.equal(parse({ systemInstruction: { parts: [{ text: "be brief" }] } }).success, true);
  assert.equal(parse({ system_instruction: { role: null, parts: [{ text: "x" }] } }).success, true);
  assert.equal(parse({ contents, systemInstruction: null }).success, true);
  assert.equal(parse({ systemInstruction: 5 }).success, false);
});

test("contents or a system instruction is still required", () => {
  assert.equal(parse({}).success, false);
  assert.equal(parse({ generationConfig: {} }).success, false);
});

test("nullish part text, content role/parts and generationConfig are accepted", () => {
  const result = parse({
    contents: [
      { role: null, parts: [{ text: null, inlineData: { mimeType: "image/png", data: "AA==" } }] },
      { role: "model", parts: null },
      { parts: [{ functionCall: { id: "c1", name: "f", args: {} }, thoughtSignature: "sig" }] },
    ],
    generationConfig: null,
  });
  assert.equal(result.success, true);
});

test("catchall keeps every native Gemini field untouched", () => {
  const body = {
    contents: [
      {
        role: "model",
        parts: [
          { text: "t", thought: true, thoughtSignature: "s1" },
          { functionCall: { id: "call-1", name: "f", args: { a: 1 } } },
          { functionResponse: { id: "call-1", name: "f", response: { ok: true } } },
          { fileData: { mimeType: "application/pdf", fileUri: "gs://b/o.pdf" } },
        ],
      },
    ],
    tools: [{ functionDeclarations: [{ name: "f", parametersJsonSchema: { type: "object" } }] }],
    toolConfig: { functionCallingConfig: { mode: "ANY", allowedFunctionNames: ["f"] } },
    generationConfig: {
      thinkingConfig: { thinkingLevel: "HIGH", includeThoughts: true },
      responseMimeType: "application/json",
      responseSchema: { type: "OBJECT" },
      responseJsonSchema: { $defs: {}, anyOf: [] },
      stopSequences: ["END"],
      topK: 20,
    },
  };
  const result = parse(body);
  assert.equal(result.success, true);
  const data = result.data as typeof body;
  assert.deepEqual(data.contents, body.contents);
  assert.deepEqual(data.tools, body.tools);
  assert.deepEqual(data.toolConfig, body.toolConfig);
  for (const key of [
    "thinkingConfig",
    "responseMimeType",
    "responseSchema",
    "responseJsonSchema",
    "stopSequences",
    "topK",
  ] as const) {
    assert.deepEqual(data.generationConfig[key], body.generationConfig[key], key);
  }
});

// ---------------------------------------------------------------------------
// 4. Body size limit
// ---------------------------------------------------------------------------

test("/api/v1beta/models gets the 50 MB LLM API body limit", () => {
  assert.equal(MAX_BODY_BYTES_LLM_API, 50 * 1024 * 1024);
  assert.equal(
    getBodySizeLimit("/api/v1beta/models/antigravity/gemini-3-pro:generateContent", {
      maxBodySizeMb: 10,
    }),
    MAX_BODY_BYTES_LLM_API
  );
  // A larger operator-configured limit still wins (rule is not fixed).
  assert.equal(
    getBodySizeLimit("/api/v1beta/models/x:generateContent", { maxBodySizeMb: 100 }),
    100 * 1024 * 1024
  );
});
