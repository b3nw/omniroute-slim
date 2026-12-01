/**
 * #39 review round 2 blockers — decision-route admission:
 *   - `allowedEndpoints` holds on every URL alias Next.js dispatches to a decision handler
 *     (`/v1/v1/…`, `/V1/…`, `/API/v1/…`), and on an alias nothing resolves at all;
 *   - a combo or `model_combo_mappings` rule matching a decision model grants no exemption
 *     from the key's model rules (decision routes call the model directly);
 *   - a refused key is answered before the body is read; bodies are byte-capped while
 *     streamed and structure-checked on the raw bytes before `JSON.parse`;
 *   - the body-independent pre-check charges no rate-limit window: one request, one charge.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { useDecollidedMigrationsDir } from "./helpers/decollidedMigrationsDir.ts";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-decisions-r3-39-"));
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.API_KEY_SECRET = process.env.API_KEY_SECRET || "decisions-r3-39-secret";
delete process.env.GEMINI_API_KEY;
delete process.env.GOOGLE_API_KEY;
useDecollidedMigrationsDir();

const core = await import("../../src/lib/db/core.ts");
const providersDb = await import("../../src/lib/db/providers.ts");
const apiKeysDb = await import("../../src/lib/db/apiKeys.ts");
const combosDb = await import("../../src/lib/db/combos.ts");
const mappingsDb = await import("../../src/lib/db/modelComboMappings.ts");
const policy = await import("../../src/shared/utils/apiKeyPolicy.ts");
const { createDecisionsRouteHandlers } =
  await import("../../src/app/api/v1/_shared/decisionsRoute.ts");
const systemOneRoute = await import("../../src/app/api/v1/systemone/route.ts");
const systemOneModelsRoute = await import("../../src/app/api/v1/systemone/models/route.ts");
const { resolveEndpointCategory } =
  await import("../../src/shared/constants/endpointCategories.ts");
const { getBodySizeLimit } = await import("../../src/shared/middleware/bodySizeGuard.ts");
const { classifyRoute } = await import("../../src/server/authz/classify.ts");
const { MAX_DECISIONS_REQUEST_BYTES: GEMINI_CAP } =
  await import("../../src/shared/validation/schemas/geminiDecisions.ts");
const { DECISION_JSON_STRUCTURE_LIMITS, exceedsJsonStructureLimits, readBoundedJsonWithSize } =
  await import("../../open-sse/services/decision/transport.ts");

const MIB = 1024 * 1024;
const OPENAI_BODY = {
  model: "openai/gpt-6-luna",
  input: "The customer asks for a refund",
  questions: [{ type: "predicate", name: "refund", instructions: "Is a refund due?" }],
};
const OPENAI_ANSWER = {
  model: "gpt-6-luna",
  answers: [{ type: "predicate", name: "refund", probability: 0.8 }],
  usage: { input_tokens: 9, output_tokens: 1 },
};
const GEMINI_BODY = {
  model: "gemini/gemini-decision-1",
  input: "A customer asks for a refund",
  questions: { refund: { type: "noul", instructions: "Is a refund due?" } },
};
const SYSTEMONE_BODY = {
  model: "typesafe/jev-latest",
  state: "The customer asks for a refund",
  questions: { risk: { type: "choice", choices: ["low", "high"] } },
};

test.after(() => {
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

for (const provider of ["openai", "typesafe", "gemini"]) {
  await providersDb.createProviderConnection({
    provider,
    authType: "apikey",
    name: `r3-${provider}`,
    apiKey: `sk-r3-${provider}`,
    isActive: true,
    testStatus: "active",
    providerSpecificData: {},
  });
}

async function createKey(name: string, permissions: Record<string, unknown> = {}) {
  const key = await apiKeysDb.createApiKey(name, "machine-39-r3");
  if (Object.keys(permissions).length > 0) {
    await apiKeysDb.updateApiKeyPermissions(key.id, permissions);
  }
  apiKeysDb.clearApiKeyCaches();
  return key;
}

function request(url: string, bearer: string, body?: unknown) {
  const headers: Record<string, string> = { Authorization: `Bearer ${bearer}` };
  if (body === undefined) return new Request(`http://localhost${url}`, { headers });
  headers["Content-Type"] = "application/json";
  return new Request(`http://localhost${url}`, {
    method: "POST",
    headers,
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

/** A chunked POST (no Content-Length) whose stream counts every chunk the route pulls. */
function streamedRequest(url: string, bearer: string, chunks: Uint8Array[]) {
  let pulls = 0;
  let cancelled = false;
  const queue = [...chunks];
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        pulls++;
        const next = queue.shift();
        if (next) controller.enqueue(next);
        else controller.close();
      },
      cancel() {
        cancelled = true;
      },
    },
    { highWaterMark: 0 }
  );
  const init = {
    method: "POST",
    headers: { Authorization: `Bearer ${bearer}`, "Content-Type": "application/json" },
    body,
    duplex: "half",
  };
  return {
    request: new Request(`http://localhost${url}`, init as RequestInit),
    pulls: () => pulls,
    cancelled: () => cancelled,
  };
}

function jsonChunks(text: string, chunkBytes = 256 * 1024): Uint8Array[] {
  const bytes = new TextEncoder().encode(text);
  const chunks: Uint8Array[] = [];
  for (let offset = 0; offset < bytes.length; offset += chunkBytes) {
    chunks.push(bytes.subarray(offset, offset + chunkBytes));
  }
  return chunks;
}

/** Decision handlers whose every upstream path (OpenAI, Gemini, System One) is counted. */
function countedUpstream() {
  const calls: string[] = [];
  const handlers = createDecisionsRouteHandlers({
    transport: (async () => {
      calls.push("openai");
      return Response.json(OPENAI_ANSWER);
    }) as never,
    geminiWorkflow: async () => {
      calls.push("gemini");
      return Response.json({ answers: { refund: { type: "noul", noul: 0.8 } } });
    },
  });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    calls.push("systemone");
    return Response.json({
      model: "typesafe/jev-latest",
      answers: { risk: { type: "choice", choice: "low", confidence: 1 } },
      usage: { input_tokens: 10, output_tokens: 2 },
    });
  }) as typeof fetch;
  return { calls, handlers, restore: () => (globalThis.fetch = originalFetch) };
}

// ─── [P1] 1 — endpoint category on every alias ─────────────────────────────

test("every Next.js alias of a decision route resolves to the decisions category", () => {
  for (const pathname of [
    "/v1/decisions",
    "/api/v1/decisions",
    "/v1/v1/decisions",
    "/api/v1/v1/decisions",
    "/V1/decisions",
    "/API/v1/decisions",
    "/API/V1/Decisions/",
    "/v1/systemone",
    "/v1/v1/systemone",
    "/V1/systemone",
    "/v1/v1/systemone/models",
    "/V1/V1/systemone/models",
  ]) {
    assert.equal(resolveEndpointCategory(pathname), "decisions", pathname);
  }
  assert.equal(resolveEndpointCategory("/chat/completions"), "chat");
  assert.equal(resolveEndpointCategory("/responses/abc"), "chat");
  assert.equal(resolveEndpointCategory("/codex/responses"), "chat");
  assert.equal(resolveEndpointCategory("/models"), "models");
  assert.equal(resolveEndpointCategory("/v1/v1/chat/completions"), "chat");
  for (const managementPath of ["/api/keys", "/API/keys", "/api/models", "/api/v1", "/"]) {
    assert.equal(resolveEndpointCategory(managementPath), null, managementPath);
  }
  assert.equal(resolveEndpointCategory("/v1/v1/decisionsx"), null);
});

test("a chat-only key gets 403 on every decision alias, before any upstream call", async () => {
  const chatOnly = await createKey("r3-chat-only", { allowedEndpoints: ["chat"] });
  const upstream = countedUpstream();
  try {
    const decisionAliases = [
      "/v1/decisions",
      "/api/v1/decisions",
      "/v1/v1/decisions",
      "/V1/decisions",
      "/API/v1/decisions",
    ];
    const responses: Array<[string, Response]> = [];
    for (const url of decisionAliases) {
      for (const body of [OPENAI_BODY, GEMINI_BODY]) {
        responses.push([url, await upstream.handlers.POST(request(url, chatOnly.key, body))]);
      }
    }
    for (const url of ["/v1/systemone", "/v1/v1/systemone", "/V1/systemone"]) {
      responses.push([url, await systemOneRoute.POST(request(url, chatOnly.key, SYSTEMONE_BODY))]);
      responses.push([url, await systemOneRoute.GET(request(url, chatOnly.key))]);
    }
    for (const url of ["/v1/v1/systemone/models", "/V1/systemone/models"]) {
      responses.push([url, await systemOneModelsRoute.GET(request(url, chatOnly.key))]);
    }
    for (const [url, response] of responses) {
      assert.equal(response.status, 403, `${url}: ${await response.clone().text()}`);
      const { error } = (await response.json()) as { error: { message: string } };
      assert.match(error.message, /Endpoint category "decisions"/, url);
    }
    assert.deepEqual(upstream.calls, []);
  } finally {
    upstream.restore();
  }
});

test("the route's own category applies even when the URL resolves to none", async () => {
  const chatOnly = await createKey("r3-unforeseen-alias", { allowedEndpoints: ["chat"] });
  const unforeseen = "/some/future-alias";
  assert.equal(resolveEndpointCategory(unforeseen), null);
  const upstream = countedUpstream();
  try {
    const responses = [
      await upstream.handlers.POST(request(unforeseen, chatOnly.key, OPENAI_BODY)),
      await upstream.handlers.POST(request(unforeseen, chatOnly.key, GEMINI_BODY)),
      await systemOneRoute.POST(request(unforeseen, chatOnly.key, SYSTEMONE_BODY)),
      await systemOneRoute.GET(request(unforeseen, chatOnly.key)),
      await systemOneModelsRoute.GET(request(unforeseen, chatOnly.key)),
    ];
    for (const response of responses) assert.equal(response.status, 403);
    assert.deepEqual(upstream.calls, []);
  } finally {
    upstream.restore();
  }

  // Both the URL's category and the expected one must be allowed.
  const viaChatUrl = await policy.enforceApiKeyPolicy(
    request("/v1/chat/completions", chatOnly.key),
    null,
    { expectedEndpointCategory: "decisions" }
  );
  assert.equal(viaChatUrl.rejection?.status, 403);
  const plainChat = await policy.enforceApiKeyPolicy(
    request("/v1/chat/completions", chatOnly.key),
    null
  );
  assert.equal(plainChat.rejection, null);
});

// ─── [P1] 3 / 4 — admission before the body, bounded and structure-checked bodies ────────

test("a refused key is answered before a single body byte is pulled", async () => {
  const chatOnly = await createKey("r3-prebody-chat-only", { allowedEndpoints: ["chat"] });
  const big = JSON.stringify({ ...OPENAI_BODY, input: "x".repeat(6 * MIB) });
  const upstream = countedUpstream();
  try {
    for (const [url, post] of [
      ["/v1/decisions", upstream.handlers.POST],
      ["/v1/systemone", systemOneRoute.POST],
    ] as const) {
      const streamed = streamedRequest(url, chatOnly.key, jsonChunks(big));
      const response = await post(streamed.request);
      assert.equal(response.status, 403, `${url}: ${await response.clone().text()}`);
      assert.equal(streamed.pulls(), 0, `${url}: body read before the key was refused`);
      assert.equal(streamed.cancelled(), true, `${url}: refused body is released`);
    }
    assert.deepEqual(upstream.calls, []);
  } finally {
    upstream.restore();
  }
});

test("System One caps chunked and declared bodies at 4 MiB", async () => {
  const key = await createKey("r3-systemone-size");
  const upstream = countedUpstream();
  try {
    const big = JSON.stringify({ ...SYSTEMONE_BODY, state: "x".repeat(5 * MIB) });
    const streamed = streamedRequest("/v1/systemone", key.key, jsonChunks(big));
    assert.equal(streamed.request.headers.get("content-length"), null);
    const chunked = await systemOneRoute.POST(streamed.request);
    assert.equal(chunked.status, 413, await chunked.clone().text());
    assert.ok(streamed.pulls() < jsonChunks(big).length, "stopped reading past the cap");

    const declared = new Request("http://localhost/v1/systemone", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key.key}`,
        "Content-Type": "application/json",
        "Content-Length": String(4 * MIB + 1),
      },
      body: JSON.stringify(SYSTEMONE_BODY),
    });
    assert.equal((await systemOneRoute.POST(declared)).status, 413);

    const malformed = await systemOneRoute.POST(request("/v1/systemone", key.key, "{nope"));
    assert.equal(malformed.status, 400);
    const deep = await systemOneRoute.POST(
      request("/v1/systemone", key.key, `{"state":${"[".repeat(5000)}`)
    );
    assert.equal(deep.status, 400);
    assert.match(await deep.text(), /overly complex/);
    assert.deepEqual(upstream.calls, []);
  } finally {
    upstream.restore();
  }
});

test("compact expansion bombs under the Gemini cap are a 400 before parsing", async () => {
  const key = await createKey("r3-bombs");
  const upstream = countedUpstream();
  try {
    const bombs = [
      // ~8 MiB of empty arrays: millions of containers once parsed.
      `{"model":"openai/gpt-6-luna","input":[${"[],".repeat(Math.ceil((8 * MIB) / 3))}[]]}`,
      `{"model":"gemini/gemini-decision-1","input":${"[".repeat(10_000)}`,
      `{${Array.from({ length: 400_000 }, (_, i) => `"k${i}":1`).join(",")}}`,
    ];
    for (const bomb of bombs) {
      const response = await upstream.handlers.POST(request("/v1/decisions", key.key, bomb));
      assert.equal(response.status, 400, await response.clone().text());
      assert.match(await response.text(), /overly complex/);
    }
    assert.deepEqual(upstream.calls, []);
  } finally {
    upstream.restore();
  }
});

test("the structure check rejects before JSON.parse runs at all", async () => {
  const bomb = `[${"[],".repeat(DECISION_JSON_STRUCTURE_LIMITS.maxContainers)}[]]`;
  const originalParse = JSON.parse;
  let parses = 0;
  JSON.parse = ((...args: Parameters<typeof JSON.parse>) => {
    parses++;
    return originalParse(...args);
  }) as typeof JSON.parse;
  try {
    await assert.rejects(
      readBoundedJsonWithSize(new Response(bomb), GEMINI_CAP, DECISION_JSON_STRUCTURE_LIMITS),
      /structural_limit/
    );
  } finally {
    JSON.parse = originalParse;
  }
  assert.equal(parses, 0);
});

test("structure limits: depth, containers, members, strings and escapes", () => {
  const encode = (text: string) => new TextEncoder().encode(text);
  const limits = DECISION_JSON_STRUCTURE_LIMITS;
  assert.equal(exceedsJsonStructureLimits(encode("[".repeat(24) + "]".repeat(24))), false);
  assert.equal(exceedsJsonStructureLimits(encode("[".repeat(25) + "]".repeat(25))), true);
  const containers = (n: number) =>
    `[${Array(n - 1)
      .fill("{}")
      .join(",")}]`;
  assert.equal(exceedsJsonStructureLimits(encode(containers(limits.maxContainers))), false);
  assert.equal(exceedsJsonStructureLimits(encode(containers(limits.maxContainers + 1))), true);
  const members = (n: number) =>
    `[${Array(n + 1)
      .fill("1")
      .join(",")}]`;
  assert.equal(exceedsJsonStructureLimits(encode(members(limits.maxMembers))), false);
  assert.equal(exceedsJsonStructureLimits(encode(members(limits.maxMembers + 1))), true);

  // Brackets, colons and commas inside strings (escaped quotes included) are not structure.
  const tight = { ...limits, maxDepth: 2, maxMembers: 1 };
  assert.equal(exceedsJsonStructureLimits(encode(`{"a":"x\\"[[[[,:,:{{"}`), tight), false);
  assert.equal(exceedsJsonStructureLimits(encode(`{"a":"x\\\\"}`), tight), false);
  assert.equal(exceedsJsonStructureLimits(encode(`{"a":"x\\\\",[[[]]]}`), tight), true);

  // Only strings longer than `longStringBytes` (media) are exempt from the structural bytes.
  const small = { ...limits, maxStructuralBytes: 1000, longStringBytes: 16 };
  const strings = (count: number, length: number) =>
    encode(JSON.stringify(Array(count).fill("a".repeat(length))));
  assert.equal(exceedsJsonStructureLimits(strings(50, 10), small), false);
  assert.equal(exceedsJsonStructureLimits(strings(200, 10), small), true);
  assert.equal(exceedsJsonStructureLimits(strings(200, 40), small), false);
});

// ─── R4 [P1] — property names are bounded before JSON.parse ────────────────────────────────

test("structure limits: a property name over maxKeyBytes is never an exempt long string", () => {
  const encode = (text: string) => new TextEncoder().encode(text);
  const limits = DECISION_JSON_STRUCTURE_LIMITS;
  assert.equal(limits.maxKeyBytes, 1024);
  const name = "k".repeat(limits.maxKeyBytes);
  assert.equal(exceedsJsonStructureLimits(encode(`{"${name}":1}`)), false);
  assert.equal(exceedsJsonStructureLimits(encode(`{"${name}k":1}`)), true);
  // Whitespace before the colon does not hide a name; escapes count as raw bytes.
  assert.equal(exceedsJsonStructureLimits(encode(`{"${name}k" \r\n\t :1}`)), true);
  assert.equal(exceedsJsonStructureLimits(encode(`{"${'\\"'.repeat(513)}":1}`)), true);
  // The same long string as a value or array element is still exempt media.
  assert.equal(exceedsJsonStructureLimits(encode(`{"a":"${name}k:"}`)), false);
  assert.equal(exceedsJsonStructureLimits(encode(`["${name}k" , "x"]`)), false);

  // Names count toward the structural bytes even when a larger name cap admits them.
  const small = { ...limits, maxStructuralBytes: 1000, longStringBytes: 16, maxKeyBytes: 4096 };
  const texts = Array.from({ length: 10 }, (_, i) => String(i).padStart(200, "k"));
  const names = `{${texts.map((text) => `"${text}":1`).join(",")}}`;
  assert.equal(exceedsJsonStructureLimits(encode(names), small), true);
  assert.equal(exceedsJsonStructureLimits(encode(JSON.stringify(texts)), small), false);
});

test("a giant property name in a Gemini body is a 400 before JSON.parse", async () => {
  const key = await createKey("r4-giant-key");
  // 1 MiB of escaped quotes: the name Zod's strict-union error would multiply 8x.
  const giant = '\\"'.repeat(MIB / 2);
  const withGiantKey = (body: unknown) =>
    JSON.stringify(body).replace('"GIANT_KEY"', () => `"${giant}"`);
  const refund = GEMINI_BODY.questions.refund;
  const bodies = [
    { ...GEMINI_BODY, input: [{ type: "text", text: "ok", GIANT_KEY: 1 }] },
    { ...GEMINI_BODY, GIANT_KEY: 1 },
    { ...GEMINI_BODY, questions: { refund, GIANT_KEY: refund } },
    { ...GEMINI_BODY, questions: { refund: { ...refund, GIANT_KEY: 1 } } },
  ].map(withGiantKey);
  const upstream = countedUpstream();
  const originalParse = JSON.parse;
  let bodyParses = 0;
  JSON.parse = ((...args: Parameters<typeof JSON.parse>) => {
    if (typeof args[0] === "string" && args[0].length > MIB) bodyParses++;
    return originalParse(...args);
  }) as typeof JSON.parse;
  try {
    for (const body of bodies) {
      assert.ok(body.length > MIB);
      const response = await upstream.handlers.POST(request("/v1/decisions", key.key, body));
      const text = await response.text();
      assert.equal(response.status, 400, text);
      assert.match(text, /Invalid or overly complex JSON body/);
      assert.ok(text.length < 1024, "the response never echoes the name");
    }
  } finally {
    JSON.parse = originalParse;
    upstream.restore();
  }
  assert.equal(bodyParses, 0);
  assert.deepEqual(upstream.calls, []);
});

test("long string values and the widest Gemini question shapes are still admitted", async () => {
  const key = await createKey("r4-wide-gemini");
  const blocks = Array.from({ length: 100 }, (_, i) => ({ type: "text", text: `step ${i}` }));
  const choices = Object.fromEntries(Array.from({ length: 255 }, (_, i) => [`c${i}`, ""]));
  const ids = Array.from({ length: 1000 }, (_, i) => `q${i}`);
  const wideInstructions = {
    ...GEMINI_BODY,
    input: "x".repeat(2 * MIB),
    questions: Object.fromEntries(ids.map((id) => [id, { type: "noul", instructions: blocks }])),
  };
  const wideChoices = {
    ...GEMINI_BODY,
    questions: Object.fromEntries(
      ids.map((id) => [id, { type: "choice", instructions: "Pick", criteria: choices }])
    ),
  };
  for (const body of [wideInstructions, wideChoices]) {
    const bytes = new TextEncoder().encode(JSON.stringify(body));
    assert.equal(exceedsJsonStructureLimits(bytes), false);
  }
  // The 1000 × 100 shape is over the Round 3 container ceiling it was rejected by.
  const r3Limits = { ...DECISION_JSON_STRUCTURE_LIMITS, maxContainers: 50_000 };
  const wideBytes = new TextEncoder().encode(JSON.stringify(wideInstructions));
  assert.equal(exceedsJsonStructureLimits(wideBytes, r3Limits), true);

  const upstream = countedUpstream();
  try {
    for (const body of [wideInstructions, wideChoices]) {
      const response = await upstream.handlers.POST(request("/v1/decisions", key.key, body));
      assert.equal(response.status, 200, await response.clone().text());
    }
    assert.deepEqual(upstream.calls, ["gemini", "gemini"]);
  } finally {
    upstream.restore();
  }
});

test("a 100 MiB base64 media string passes the structure check", () => {
  const prefix = new TextEncoder().encode(
    '{"model":"gemini/gemini-decision-1","input":[{"type":"image","mime_type":"image/png","data":"'
  );
  const suffix = new TextEncoder().encode('"}],"questions":{}}');
  const bytes = new Uint8Array(prefix.length + 100 * MIB + suffix.length).fill(0x41);
  bytes.set(prefix, 0);
  bytes.set(suffix, bytes.length - suffix.length);
  assert.equal(exceedsJsonStructureLimits(bytes), false);
});

test("a large base64 Gemini upload is admitted end to end; OpenAI keeps its 4 MiB cap", async () => {
  const key = await createKey("r3-gemini-media");
  const upstream = countedUpstream();
  try {
    const media = {
      ...GEMINI_BODY,
      input: [
        { type: "text", text: "Is this receipt eligible for a refund?" },
        { type: "image", mime_type: "image/png", data: "QUFB".repeat(3 * MIB) },
      ],
    };
    const streamed = streamedRequest("/v1/decisions", key.key, jsonChunks(JSON.stringify(media)));
    const response = await upstream.handlers.POST(streamed.request);
    assert.equal(response.status, 200, await response.clone().text());
    assert.deepEqual(upstream.calls, ["gemini"]);

    const openAi = { ...OPENAI_BODY, input: "x".repeat(5 * MIB) };
    const tooLarge = streamedRequest("/v1/decisions", key.key, jsonChunks(JSON.stringify(openAi)));
    assert.equal((await upstream.handlers.POST(tooLarge.request)).status, 413);
    assert.deepEqual(upstream.calls, ["gemini"]);
  } finally {
    upstream.restore();
  }
});

test("middleware admits declared Gemini uploads up to the route's 145 MiB cap", () => {
  assert.equal(GEMINI_CAP, 145 * MIB);
  for (const pathname of ["/v1/decisions", "/v1/v1/decisions", "/V1/decisions"]) {
    const guarded = classifyRoute(pathname, "POST").normalizedPath;
    assert.equal(getBodySizeLimit(guarded), GEMINI_CAP, pathname);
  }
});

// ─── one request, one rate-limit charge ────────────────────────────────────

test("the pre-body check charges no rate-limit window", async () => {
  const key = await createKey("r3-prebody-rate", { rateLimits: [{ limit: 1, window: 60 }] });
  for (let i = 0; i < 3; i++) {
    const pre = await policy.enforceApiKeyPreBodyPolicy(request("/v1/decisions", key.key), {
      expectedEndpointCategory: "decisions",
    });
    assert.equal(pre.rejection, null);
  }
  const first = await policy.enforceApiKeyPolicy(request("/v1/decisions", key.key), null);
  assert.equal(first.rejection, null);
  const second = await policy.enforceApiKeyPolicy(request("/v1/decisions", key.key), null);
  assert.equal(second.rejection?.status, 429);
});

test("a decision request is charged once by a one-request rate limit", async () => {
  const upstream = countedUpstream();
  const post = (name: string, bearer: string) => {
    if (name === "systemone") {
      return systemOneRoute.POST(request("/v1/systemone", bearer, SYSTEMONE_BODY));
    }
    const body = name === "gemini" ? GEMINI_BODY : OPENAI_BODY;
    return upstream.handlers.POST(request("/v1/decisions", bearer, body));
  };
  try {
    for (const name of ["openai", "gemini", "systemone"]) {
      const key = await createKey(`r3-rate-${name}`, { rateLimits: [{ limit: 1, window: 60 }] });
      const first = await post(name, key.key);
      assert.equal(first.status, 200, `${name}: ${await first.clone().text()}`);
      const second = await post(name, key.key);
      assert.equal(second.status, 429, name);
    }
    assert.deepEqual(upstream.calls, ["openai", "gemini", "systemone"]);
  } finally {
    upstream.restore();
  }
});

// ─── [P1] 2 — combos and combo mappings never exempt a direct decision target ──────────

test("combo mappings matching a decision model do not bypass the key's model rules", async () => {
  await combosDb.createCombo({
    name: "r3-decisions-mapped",
    strategy: "priority",
    models: ["anthropic/claude-3-5-sonnet"],
  });
  const combo = await combosDb.getComboByName("r3-decisions-mapped");
  assert.ok(combo?.id);
  for (const pattern of ["gemini/*", "openai/*", "typesafe/*"]) {
    await mappingsDb.createModelComboMapping({ pattern, comboId: combo.id as string });
  }
  for (const model of ["gemini/gemini-decision-1", "openai/gpt-6-luna", "typesafe/jev-latest"]) {
    assert.ok(await mappingsDb.resolveComboForModel(model), `${model} maps to a combo`);
  }

  const blockedModels = ["gemini/*", "openai/*", "typesafe/*"];
  const keys = [
    await createKey("r3-mapped-blocked", { blockedModels }),
    await createKey("r3-mapped-restricted", {
      modelAccessMode: "restricted",
      allowedModels: ["anthropic/*"],
    }),
  ];
  // The mappings really match: a default (chat/combo) caller is routed to the combo, whose
  // own targets are authorized when it runs. Decision routes run no combo.
  const chatPolicy = await policy.enforceApiKeyPolicy(
    request("/v1/chat/completions", keys[0].key),
    "openai/gpt-6-luna"
  );
  assert.equal(chatPolicy.rejection, null);

  const upstream = countedUpstream();
  try {
    for (const key of keys) {
      const statuses = [
        (await upstream.handlers.POST(request("/v1/decisions", key.key, OPENAI_BODY))).status,
        (await upstream.handlers.POST(request("/v1/decisions", key.key, GEMINI_BODY))).status,
        (
          await upstream.handlers.POST(
            request("/v1/decisions", key.key, { ...GEMINI_BODY, model: "gemini-decision-1" })
          )
        ).status,
        (await systemOneRoute.POST(request("/v1/systemone", key.key, SYSTEMONE_BODY))).status,
        (
          await systemOneRoute.POST(
            request("/v1/systemone", key.key, { ...SYSTEMONE_BODY, model: "jev-latest" })
          )
        ).status,
      ];
      assert.deepEqual(statuses, [403, 403, 403, 403, 403]);
    }
    assert.deepEqual(upstream.calls, [], "refused before credential selection");
  } finally {
    upstream.restore();
  }
});
