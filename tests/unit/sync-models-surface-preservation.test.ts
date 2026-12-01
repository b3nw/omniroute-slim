/**
 * Multi-surface `sync-models` preservation + keyless local embeddings.
 *
 * Production defect (2026-11-22): `POST /api/providers/[id]/sync-models` asked the
 * provider `/models` route for the chat surface only, so an Ollama re-sync stripped
 * every `["embeddings"]` / `["images"]` model from `syncedAvailableModels` and the
 * embedding combo step pinned to that host started failing with HTTP 400.
 * Once the embeddings survive, the synced endpoint route hard-coded bearer auth,
 * so a keyless Ollama / LM Studio host answered 401 instead.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-sync-surface-"));
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.APP_LOG_TO_FILE = "false";
process.env.REQUIRE_API_KEY = "false";
if (!process.env.API_KEY_SECRET) process.env.API_KEY_SECRET = "sync-surface-test-secret";

const core = await import("../../src/lib/db/core.ts");
const apiKeysDb = await import("../../src/lib/db/apiKeys.ts");
const providersDb = await import("../../src/lib/db/providers.ts");
const modelsDb = await import("../../src/lib/db/models.ts");
const scheduler = await import("../../src/shared/services/modelSyncScheduler.ts");
const syncRoute = await import("../../src/app/api/providers/[id]/sync-models/route.ts");
const providerModelsRoute = await import("../../src/app/api/providers/[id]/models/route.ts");
const embeddingsRoute = await import("../../src/app/api/v1/embeddings/route.ts");
const embeddingService = await import("../../src/lib/embeddings/service.ts");
const embeddingRegistry = await import("../../open-sse/config/embeddingRegistry.ts");
const providerWildcard = await import("../../open-sse/services/combo/providerWildcard.ts");
const { createCombo } = await import("../../src/lib/db/combos.ts");
const { createProviderNode } = await import("../../src/lib/db/providers/nodes.ts");
const importHandlers =
  await import("../../src/app/(dashboard)/dashboard/providers/[id]/hooks/useModelImportHandlers.ts");

const originalFetch = globalThis.fetch;
const OLLAMA_BASE_URL = "http://127.0.0.1:18434/v1";
const OLLAMA_EMBEDDINGS_URL = "http://127.0.0.1:18434/v1/embeddings";
const SURFACE_HEADER = "x-omniroute-model-surface";

/** Ollama `/api/show` capabilities per model, as the issue's host reported them. */
const OLLAMA_SHOW: Record<string, string[]> = {
  "gemma4:latest": ["completion", "tools"],
  "qwen3:8b": ["completion"],
  "llama3.2:latest": ["completion"],
  "embeddinggemma-2:latest": ["embedding"],
  "nomic-embed-text:latest": ["embedding"],
  "all-minilm:latest": ["embedding"],
  "flux-image:latest": ["image"],
};
const EMBEDDING_IDS = ["embeddinggemma-2:latest", "nomic-embed-text:latest", "all-minilm:latest"];
const CHAT_IDS = ["gemma4:latest", "qwen3:8b", "llama3.2:latest"];

type UpstreamCall = { url: string; headers: Headers; body: Record<string, unknown> };
type FetchState = { internalSurfaceHeaders: Array<string | null>; embeddingCalls: UpstreamCall[] };

function embeddingOk(): Response {
  return Response.json({
    object: "list",
    data: [{ object: "embedding", embedding: [0.1, 0.2, 0.3], index: 0 }],
    model: "embeddinggemma-2:latest",
    usage: { prompt_tokens: 2, total_tokens: 2 },
  });
}

function parseBody(init: RequestInit | undefined): Record<string, unknown> {
  try {
    return JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
  } catch {
    return {};
  }
}

/** Route the sync self-fetch through the real `/models` route and mock the Ollama host. */
function installFetchMock(
  internalModels?: (headers: Headers) => Response | Promise<Response>
): FetchState {
  const state: FetchState = { internalSurfaceHeaders: [], embeddingCalls: [] };
  const internalBase = scheduler.getModelSyncInternalBaseUrl();
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const headers = new Headers(init?.headers);
    if (url.includes("__readiness_probe__")) return new Response(null, { status: 404 });
    if (url.startsWith(`${internalBase}/api/providers/`)) {
      state.internalSurfaceHeaders.push(headers.get(SURFACE_HEADER));
      if (internalModels) return internalModels(headers);
      const parsed = new URL(url);
      const id = decodeURIComponent(parsed.pathname.split("/")[3] || "");
      return providerModelsRoute.GET(
        new Request(`http://localhost${parsed.pathname}${parsed.search}`, { headers }),
        { params: { id } }
      );
    }
    if (url.endsWith("/v1/models")) {
      return Response.json({
        data: Object.keys(OLLAMA_SHOW).map((id) => ({ id, object: "model" })),
      });
    }
    if (url.endsWith("/api/show")) {
      const model = String(parseBody(init).model || "");
      return Response.json({ capabilities: OLLAMA_SHOW[model] || [] });
    }
    if (url.endsWith("/embeddings")) {
      state.embeddingCalls.push({ url, headers, body: parseBody(init) });
      return embeddingOk();
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  return state;
}

async function resetStorage() {
  globalThis.fetch = originalFetch;
  syncRoute.__resetLoopbackReadinessForTests();
  core.resetDbInstance();
  apiKeysDb.resetApiKeyState();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  fs.mkdirSync(TEST_DATA_DIR, { recursive: true });
}

test.beforeEach(resetStorage);

test.after(() => {
  globalThis.fetch = originalFetch;
  core.resetDbInstance();
  apiKeysDb.resetApiKeyState();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

async function createOllamaConnection(
  options: { baseUrl?: string; apiKey?: string } = {}
): Promise<string> {
  const keyed = typeof options.apiKey === "string";
  const created = (await providersDb.createProviderConnection({
    provider: "ollama-local",
    authType: keyed ? "apikey" : "none",
    name: keyed ? "Ollama keyed" : "Ollama keyless",
    ...(keyed ? { apiKey: options.apiKey } : {}),
    isActive: true,
    testStatus: "active",
    priority: 1,
    providerSpecificData: options.baseUrl === undefined ? {} : { baseUrl: options.baseUrl },
  })) as { id: string };
  return created.id;
}

async function runSync(connectionId: string): Promise<Response> {
  return syncRoute.POST(
    new Request(`http://localhost/api/providers/${connectionId}/sync-models`, {
      method: "POST",
      headers: scheduler.buildModelSyncInternalHeaders(),
    }),
    { params: Promise.resolve({ id: connectionId }) }
  );
}

async function seedTaggedOllamaInventory(connectionId: string) {
  await modelsDb.replaceSyncedAvailableModelsForConnection("ollama-local", connectionId, [
    { id: "gemma4:latest", name: "gemma4:latest", supportedEndpoints: ["chat"] },
    ...EMBEDDING_IDS.map((id) => ({
      id,
      name: id,
      apiFormat: "embeddings",
      supportedEndpoints: ["embeddings"],
    })),
  ]);
}

async function postEmbeddings(model: string): Promise<Response> {
  return embeddingsRoute.POST(
    new Request("http://localhost/v1/embeddings", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model, input: "hello world" }),
    }),
    {}
  );
}

function assertKeylessDispatch(state: FetchState, expectedUrl: string, label: string) {
  const call = state.embeddingCalls.at(-1);
  assert.ok(call, `${label}: an upstream embeddings call must be dispatched`);
  assert.equal(call.url, expectedUrl, `${label}: must target the connection host`);
  assert.equal(call.headers.get("authorization"), null, `${label}: keyless must send no auth`);
}

// ── 3.1 write side ──────────────────────────────────────────────────────────

test("sync-models keeps ollama-local chat, embedding and image models with their endpoints", async () => {
  const connectionId = await createOllamaConnection({ baseUrl: OLLAMA_BASE_URL });
  const state = installFetchMock();

  const response = await runSync(connectionId);
  assert.equal(response.status, 200, await response.clone().text());

  assert.ok(state.internalSurfaceHeaders.length > 0, "sync must fetch the provider /models route");
  assert.deepEqual(
    state.internalSurfaceHeaders.filter((value) => value !== null),
    [],
    "a self-hosted provider must not request the chat-only model surface"
  );

  const persisted = await modelsDb.getSyncedAvailableModelsForConnection(
    "ollama-local",
    connectionId
  );
  const byId = new Map(persisted.map((model) => [model.id, model]));
  for (const id of EMBEDDING_IDS) {
    assert.deepEqual(byId.get(id)?.supportedEndpoints, ["embeddings"], `${id} must survive sync`);
    assert.equal(byId.get(id)?.apiFormat, "embeddings");
  }
  assert.deepEqual(byId.get("flux-image:latest")?.supportedEndpoints, ["images"]);
  for (const id of CHAT_IDS) {
    assert.deepEqual(byId.get(id)?.supportedEndpoints, ["chat"], `${id} must stay a chat model`);
  }
  assert.equal(persisted.length, Object.keys(OLLAMA_SHOW).length);
});

test("control: openai sync-models still requests the chat surface and drops image/video models (#11271)", async () => {
  const created = (await providersDb.createProviderConnection({
    provider: "openai",
    authType: "apikey",
    name: "OpenAI",
    apiKey: "test-key",
  })) as { id: string };
  const state = installFetchMock(() =>
    Response.json({
      models: [
        { id: "gpt-4o-mini", name: "GPT-4o mini" },
        { id: "gpt-image-1", name: "GPT Image 1" },
        { id: "sora-2", name: "Sora 2" },
      ],
    })
  );

  const response = await runSync(created.id);
  assert.equal(response.status, 200, await response.clone().text());
  assert.deepEqual(state.internalSurfaceHeaders, ["chat"]);

  const persisted = await modelsDb.getSyncedAvailableModelsForConnection("openai", created.id);
  const ids = persisted.map((model) => model.id);
  assert.ok(ids.includes("gpt-4o-mini"));
  assert.ok(!ids.includes("gpt-image-1"), "gpt-image-* must stay out of the OpenAI catalog");
  assert.ok(!ids.includes("sora-2"), "sora-* must stay out of the OpenAI catalog");
});

test("UI import omits chatOnly for self-hosted passthrough providers only", () => {
  const buildUrl = (importHandlers as Record<string, unknown>).buildImportModelsUrl;
  assert.equal(
    typeof buildUrl,
    "function",
    "useModelImportHandlers must export buildImportModelsUrl"
  );
  const build = buildUrl as (importTargetId: string, providerId: string) => string;
  assert.equal(build("conn-1", "ollama-local"), "/api/providers/conn-1/models?refresh=true");
  assert.equal(build("conn-2", "lm-studio"), "/api/providers/conn-2/models?refresh=true");
  assert.equal(
    build("conn-3", "openai"),
    "/api/providers/conn-3/models?refresh=true&chatOnly=true"
  );
  assert.equal(
    build("conn 4", "openrouter"),
    "/api/providers/conn%204/models?refresh=true&chatOnly=true"
  );

  const source = fs.readFileSync(
    path.join(
      process.cwd(),
      "src/app/(dashboard)/dashboard/providers/[id]/hooks/useModelImportHandlers.ts"
    ),
    "utf8"
  );
  const handlerStart = source.indexOf("const handleImportModels");
  const handlerEnd = source.indexOf("const handleCompatibleImportWithProgress", handlerStart);
  assert.ok(handlerStart > 0 && handlerEnd > handlerStart, "handleImportModels must exist");
  const handlerBody = source.slice(handlerStart, handlerEnd);
  assert.ok(handlerBody.includes("buildImportModelsUrl("), "the handler must use the helper");
  assert.ok(!handlerBody.includes("chatOnly=true"), "the handler must not hard-code chatOnly");
});

// ── 3.2 keyless local embeddings ────────────────────────────────────────────

test("keyless ollama-local /v1/embeddings dispatches without auth after sync-models", async () => {
  const connectionId = await createOllamaConnection({ baseUrl: OLLAMA_BASE_URL });
  const state = installFetchMock();
  const sync = await runSync(connectionId);
  assert.equal(sync.status, 200);

  for (const model of ["ollama-local/embeddinggemma-2:latest", "ollama/embeddinggemma-2:latest"]) {
    const response = await postEmbeddings(model);
    assert.equal(response.status, 200, `${model}: ${await response.clone().text()}`);
    assertKeylessDispatch(state, OLLAMA_EMBEDDINGS_URL, model);
  }

  const pinned = await embeddingService.createEmbeddingResponse(
    { model: "ollama-local/embeddinggemma-2:latest", input: "pinned" },
    { connectionId }
  );
  assert.equal(pinned.status, 200, `pinned connectionId: ${await pinned.clone().text()}`);
  assertKeylessDispatch(state, OLLAMA_EMBEDDINGS_URL, "pinned connectionId");

  const allowlisted = await embeddingService.createEmbeddingResponse(
    { model: "ollama/nomic-embed-text:latest", input: "allowlisted" },
    { allowedConnections: [connectionId] }
  );
  assert.equal(allowlisted.status, 200, `allowedConnections: ${await allowlisted.clone().text()}`);
  assertKeylessDispatch(state, OLLAMA_EMBEDDINGS_URL, "allowedConnections");
});

test("keyless synced embedding route never sends bearer auth and normalizes the base URL", async () => {
  const variants: Array<[string | undefined, string]> = [
    ["http://127.0.0.1:18434/v1", OLLAMA_EMBEDDINGS_URL],
    ["http://127.0.0.1:18434/v1/embeddings", OLLAMA_EMBEDDINGS_URL],
    ["http://127.0.0.1:18434/", OLLAMA_EMBEDDINGS_URL],
    ["", "http://localhost:11434/v1/embeddings"],
    [undefined, "http://localhost:11434/v1/embeddings"],
  ];
  for (const [baseUrl, expectedUrl] of variants) {
    await resetStorage();
    const connectionId = await createOllamaConnection({ baseUrl });
    await seedTaggedOllamaInventory(connectionId);
    const state = installFetchMock();
    const label = `baseUrl=${JSON.stringify(baseUrl)}`;

    const response = await postEmbeddings("ollama-local/embeddinggemma-2:latest");
    assert.equal(response.status, 200, `${label}: ${await response.clone().text()}`);
    assertKeylessDispatch(state, expectedUrl, label);
    assert.equal(state.embeddingCalls.at(-1)?.body.model, "embeddinggemma-2:latest");

    const alias = await embeddingService.createEmbeddingResponse(
      { model: "ollama/all-minilm:latest", input: "alias" },
      { connectionId }
    );
    assert.equal(alias.status, 200, `${label} alias: ${await alias.clone().text()}`);
    assertKeylessDispatch(state, expectedUrl, `${label} alias`);
  }
});

test("control: keyed ollama-local synced embedding route keeps Bearer auth", async () => {
  const connectionId = await createOllamaConnection({
    baseUrl: OLLAMA_BASE_URL,
    apiKey: "test-key",
  });
  await seedTaggedOllamaInventory(connectionId);
  const state = installFetchMock();

  const response = await postEmbeddings("ollama-local/embeddinggemma-2:latest");
  assert.equal(response.status, 200, await response.clone().text());
  const call = state.embeddingCalls.at(-1);
  assert.equal(call?.url, OLLAMA_EMBEDDINGS_URL);
  assert.equal(call?.headers.get("authorization"), "Bearer test-key");
});

// ── R3 [P2-1] surface-aware provider-wildcard expansion ─────────────────────

const SURFACE_INVENTORY: Array<[string, string]> = [
  ["gemma4:latest", "chat"],
  ["nomic-embed-text:latest", "embeddings"],
  ["embeddinggemma-2:latest", "embeddings"],
  ["flux-image:latest", "images"],
  ["whisper-large:latest", "audio/transcriptions"],
];
const SURFACE_EMBEDDING_IDS = new Set(["nomic-embed-text:latest", "embeddinggemma-2:latest"]);
const ALL_SURFACE_IDS = SURFACE_INVENTORY.map(([id]) => `ollama-local/${id}`).sort();
const EMBEDDING_WILDCARD_IDS = [
  "ollama-local/embeddinggemma-2:latest",
  "ollama-local/nomic-embed-text:latest",
];

async function seedSurfaceInventory(inventory = SURFACE_INVENTORY): Promise<string> {
  const connectionId = await createOllamaConnection({ baseUrl: OLLAMA_BASE_URL });
  await modelsDb.replaceSyncedAvailableModelsForConnection(
    "ollama-local",
    connectionId,
    inventory.map(([id, endpoint]) => ({ id, name: id, supportedEndpoints: [endpoint] }))
  );
  return connectionId;
}

function stepModelIds(models: unknown): string[] {
  return (models as unknown[])
    .map((step) => (typeof step === "string" ? step : String((step as { model?: unknown }).model)))
    .sort();
}

async function expandIds(models: string[], endpointPath?: string): Promise<string[]> {
  const combo = { name: "r3-wild", models } as never;
  const expanded = await providerWildcard.expandProviderWildcardsInCombo(combo, endpointPath);
  return stepModelIds(expanded.models);
}

test("[P2-1] provider wildcards expand per surface: chat stays chat-only, embeddings get embedding models", async () => {
  await seedSurfaceInventory();
  for (const endpoint of [undefined, "/v1/chat/completions", "/v1/messages", "/v1/responses"]) {
    const label = `endpointPath=${String(endpoint)}`;
    const chatIds = await expandIds(["ollama-local/*"], endpoint);
    assert.deepEqual(chatIds, ["ollama-local/gemma4:latest"], label);
    const prefixIds = await expandIds(["ollama-local/nomic-*"], endpoint);
    assert.deepEqual(prefixIds, ["ollama-local/nomic-*"], label);
  }
  for (const endpoint of ["/v1/embeddings", "embeddings"]) {
    const label = `endpointPath=${endpoint}`;
    assert.deepEqual(await expandIds(["ollama-local/*"], endpoint), EMBEDDING_WILDCARD_IDS, label);
    const prefixIds = await expandIds(["ollama-local/nomic-*"], endpoint);
    assert.deepEqual(prefixIds, ["ollama-local/nomic-embed-text:latest"], label);
  }
});

test("[P2-1] image-surface wildcards expand to image models only", async () => {
  await seedSurfaceInventory();
  for (const endpoint of ["/v1/images/generations", "images"]) {
    const ids = await expandIds(["ollama-local/*"], endpoint);
    assert.deepEqual(ids, ["ollama-local/flux-image:latest"], `endpointPath=${endpoint}`);
  }
});

test("[P2-1] specialty endpoints keep every live catalog model (no chat-only filter)", async () => {
  await seedSurfaceInventory();
  for (const endpoint of ["/v1/audio/transcriptions", "/v1/rerank"]) {
    const ids = await expandIds(["ollama-local/*"], endpoint);
    assert.deepEqual(ids, ALL_SURFACE_IDS, `endpointPath=${endpoint}`);
  }
});

test("[P2-1] expandComboWildcards expands the combo and its nested collection per surface", async () => {
  await seedSurfaceInventory();
  const expandComboWildcards = (providerWildcard as Record<string, unknown>).expandComboWildcards;
  assert.equal(typeof expandComboWildcards, "function", "providerWildcard must export it");
  const expand = expandComboWildcards as (
    combo: unknown,
    all: unknown,
    endpointPath?: string
  ) => Promise<{ expandedCombo: { models: unknown }; expandedAllCombos: unknown }>;
  const child = { name: "r3-child", models: ["ollama-local/nomic-*"] };
  const parent = { name: "r3-parent", models: ["r3-child"] };
  for (const all of [[parent, child], { combos: [parent, child] }]) {
    const { expandedCombo, expandedAllCombos } = await expand(parent, all, "/v1/embeddings");
    assert.deepEqual(stepModelIds(expandedCombo.models), ["r3-child"]);
    const list = (
      Array.isArray(expandedAllCombos)
        ? expandedAllCombos
        : (expandedAllCombos as { combos: unknown[] }).combos
    ) as Array<{ models: unknown }>;
    assert.deepEqual(stepModelIds(list[1].models), ["ollama-local/nomic-embed-text:latest"]);
  }
});

async function assertEmbeddingComboDispatch(name: string, expectedModel?: string) {
  const state = installFetchMock();
  const response = await embeddingService.createEmbeddingResponse({ model: name, input: "hi" });
  assert.equal(response.status, 200, `${name}: ${await response.clone().text()}`);
  const call = state.embeddingCalls.at(-1);
  assert.equal(call?.url, OLLAMA_EMBEDDINGS_URL, `${name}: must reach the ollama-local host`);
  const model = String(call?.body.model);
  assert.ok(SURFACE_EMBEDDING_IDS.has(model), `${name}: dispatched non-embedding model ${model}`);
  if (expectedModel) assert.equal(model, expectedModel, name);
}

test("[P2-1] /v1/embeddings priority, weighted and nested combos expand wildcards to embedding models", async () => {
  await seedSurfaceInventory();
  const nomic = "nomic-embed-text:latest";
  const cases: Array<[string, string, string[], string?]> = [
    ["r3-child", "priority", ["ollama-local/nomic-*"], nomic],
    ["r3-prio-all", "priority", ["ollama-local/*"]],
    ["r3-weighted-all", "weighted", ["ollama-local/*"]],
    ["r3-weighted-prefix", "weighted", ["ollama-local/nomic-*"], nomic],
    ["r3-nested", "priority", ["r3-child"], nomic],
  ];
  for (const [name, strategy, models] of cases) await createCombo({ name, strategy, models });
  for (const [name, , , expected] of cases) await assertEmbeddingComboDispatch(name, expected);
});

test("[P2-1] /v1/embeddings round-robin combos expand wildcards to embedding models", async () => {
  await seedSurfaceInventory();
  const strategy = "round-robin";
  await createCombo({ name: "r3-rr-prefix", strategy, models: ["ollama-local/nomic-*"] });
  await createCombo({ name: "r3-rr-all", strategy, models: ["ollama-local/*"] });
  await assertEmbeddingComboDispatch("r3-rr-prefix", "nomic-embed-text:latest");
  for (let i = 0; i < 3; i += 1) await assertEmbeddingComboDispatch("r3-rr-all");
});

test("[P2-1] audio transcription combos pass their endpoint path to handleComboChat", () => {
  const source = fs.readFileSync(
    path.join(process.cwd(), "src/app/api/v1/audio/transcriptions/route.ts"),
    "utf8"
  );
  const callStart = source.indexOf("handleComboChat({");
  assert.ok(callStart > 0, "the transcription route must dispatch combos via handleComboChat");
  const call = source.slice(callStart, source.indexOf("} as any);", callStart));
  assert.match(call, /endpointPath:\s*"\/v1\/audio\/transcriptions"/);
});

// ── R4 [P2-1] chat dialects and unknown paths default to the chat surface ───

const R4_INVENTORY: Array<[string, string]> = [
  ["gemma4:latest", "chat"],
  ["nomic-embed-text:latest", "embeddings"],
  ["flux-image:latest", "images"],
];
const R4_ALL_IDS = R4_INVENTORY.map(([id]) => `ollama-local/${id}`).sort();
const R4_CHAT_PATHS = [
  "/v1/completions",
  "/v1beta/models/my-combo:generateContent",
  "/v1beta/models/my-combo:streamGenerateContent",
  "/v1/antigravity",
  "/v1/chat/completions",
  "/v1/messages",
  "/v1/responses",
  "/v1/providers/ollama-local/chat/completions",
  undefined,
  null,
  "",
  "/v1/future-chat-dialect",
];
const R4_SPECIALTY_PATHS = [
  "/v1/audio/transcriptions",
  "/v1/rerank",
  "/v1/audio/speech",
  "/v1/videos/generations",
  "/v1/moderations",
  "/v1/realtime",
];

/** Expand `ollama-local/*` via the combo helper and the combo + collection helper. */
async function expandBothWays(endpoint: string | null | undefined): Promise<string[][]> {
  const combo = { name: "r4-wild", models: ["ollama-local/*"] } as never;
  const direct = await providerWildcard.expandProviderWildcardsInCombo(combo, endpoint);
  const { expandedCombo, expandedAllCombos } = await providerWildcard.expandComboWildcards(
    combo,
    [combo] as never,
    endpoint
  );
  const nested = (expandedAllCombos as Array<{ models: unknown }>)[0].models;
  return [direct.models, expandedCombo.models, nested].map(stepModelIds);
}

/** Compare every endpoint at once so a failure lists each leaking path. */
async function assertExpansions(cases: Array<[string | null | undefined, string[]]>) {
  const actual: Record<string, string[][]> = {};
  const expected: Record<string, string[][]> = {};
  for (const [endpoint, ids] of cases) {
    actual[String(endpoint)] = await expandBothWays(endpoint);
    expected[String(endpoint)] = [ids, ids, ids];
  }
  assert.deepEqual(actual, expected);
}

test("[P2-1] chat dialects, empty and unknown endpoint paths expand wildcards to chat models only", async () => {
  await seedSurfaceInventory(R4_INVENTORY);
  const chatOnly = ["ollama-local/gemma4:latest"];
  await assertExpansions(R4_CHAT_PATHS.map((endpoint) => [endpoint, chatOnly]));
});

test("[P2-1] control: embedding, image and specialty endpoints keep their own surfaces", async () => {
  await seedSurfaceInventory(R4_INVENTORY);
  const embed = ["ollama-local/nomic-embed-text:latest"];
  await assertExpansions([
    ["/v1/embeddings", embed],
    ["/v1beta/models/my-combo:embedContent", embed],
    ["/v1beta/models/my-combo:batchEmbedContents", embed],
    ["/v1/images/generations", ["ollama-local/flux-image:latest"]],
    ...R4_SPECIALTY_PATHS.map((endpoint): [string, string[]] => [endpoint, R4_ALL_IDS]),
  ]);
});

// ── R3 [P2-2] configured provider_nodes win over the "ollama" alias ─────────

const LAN_BASE_URL = "http://192.168.55.10:11434/v1";
const REMOTE_BASE_URL = "https://ollama.example.test/v1";
const NOMIC_ALIAS_MODEL = "ollama/nomic-embed-text:latest";

function dynamicNode(prefix: string, baseUrl: string) {
  const row = { prefix, name: `${prefix} node`, baseUrl, apiType: "embeddings" };
  return embeddingRegistry.buildDynamicEmbeddingProvider(row);
}

async function seedOllamaPrefixNode(baseUrl: string, prefix = "ollama"): Promise<string> {
  const node = (await createProviderNode({
    type: "openai-compatible-embeddings",
    name: `Ollama ${prefix}`,
    prefix,
    apiType: "embeddings",
    baseUrl,
  })) as { id: string };
  return node.id;
}

async function seedCoexistingOllamaLocal(apiKey?: string): Promise<string> {
  const connectionId = await createOllamaConnection({ baseUrl: OLLAMA_BASE_URL, apiKey });
  await seedTaggedOllamaInventory(connectionId);
  return connectionId;
}

type LabeledRun = [string, () => Promise<Response>];

test("[P2-2] parseEmbeddingModel prefers a configured ollama provider_node over the alias", () => {
  const { parseEmbeddingModel } = embeddingRegistry;
  const lan = [dynamicNode("ollama", LAN_BASE_URL)];
  assert.deepEqual(parseEmbeddingModel("ollama/nomic-embed-text", lan), {
    provider: "ollama",
    model: "nomic-embed-text",
  });
  const aliased = { provider: "ollama-local", model: "embeddinggemma-2:latest" };
  assert.deepEqual(parseEmbeddingModel("ollama/embeddinggemma-2:latest"), aliased);
  const unrelated = [dynamicNode("custom-embed", LAN_BASE_URL)];
  assert.deepEqual(parseEmbeddingModel("ollama/embeddinggemma-2:latest", unrelated), aliased);
  assert.deepEqual(parseEmbeddingModel("ollama-local/nomic-embed-text", lan), {
    provider: "ollama-local",
    model: "nomic-embed-text",
  });
});

test("[P2-2] a LAN provider_node with prefix ollama wins over a synced ollama-local route", async () => {
  await seedOllamaPrefixNode(LAN_BASE_URL);
  await seedCoexistingOllamaLocal();
  const state = installFetchMock();
  const body = { model: NOMIC_ALIAS_MODEL, input: "hi" };
  const runs: LabeledRun[] = [
    ["service", () => embeddingService.createEmbeddingResponse(body)],
    ["route", () => postEmbeddings(NOMIC_ALIAS_MODEL)],
  ];
  for (const [label, run] of runs) {
    const response = await run();
    assert.equal(response.status, 200, `${label}: ${await response.clone().text()}`);
    assertKeylessDispatch(state, "http://192.168.55.10:11434/v1/embeddings", label);
    assert.equal(state.embeddingCalls.at(-1)?.body.model, "nomic-embed-text:latest", label);
  }
});

test("[P2-2] a remote HTTPS provider_node with prefix ollama keeps its bearer connection", async () => {
  const nodeId = await seedOllamaPrefixNode(REMOTE_BASE_URL);
  const remote = (await providersDb.createProviderConnection({
    provider: nodeId,
    authType: "apikey",
    name: "Remote Ollama",
    apiKey: "remote-token",
    priority: 1,
    isActive: true,
    testStatus: "active",
  })) as { id: string };
  await seedCoexistingOllamaLocal();
  const state = installFetchMock();
  const body = { model: NOMIC_ALIAS_MODEL, input: "hi" };
  const allowlisted = { allowedConnections: [remote.id] };
  const runs: LabeledRun[] = [
    ["allowlisted", () => embeddingService.createEmbeddingResponse(body, allowlisted)],
    ["unrestricted", () => embeddingService.createEmbeddingResponse(body)],
    ["route", () => postEmbeddings(NOMIC_ALIAS_MODEL)],
  ];
  for (const [label, run] of runs) {
    const response = await run();
    assert.equal(response.status, 200, `${label}: ${await response.clone().text()}`);
    const call = state.embeddingCalls.at(-1);
    assert.equal(call?.url, "https://ollama.example.test/v1/embeddings", label);
    assert.equal(call?.headers.get("authorization"), "Bearer remote-token", label);
    assert.equal(call?.body.model, "nomic-embed-text:latest", label);
  }
});

test("control: a google provider_node does not steal the google/gemini-embedding-2 model alias", async () => {
  const nodeId = await seedOllamaPrefixNode("https://google-node.example.test/v1", "google");
  const connection = { authType: "apikey", isActive: true, testStatus: "active", priority: 1 };
  await providersDb.createProviderConnection({
    ...connection,
    provider: nodeId,
    name: "google node",
    apiKey: "node-token",
  });
  await providersDb.createProviderConnection({
    ...connection,
    provider: "gemini",
    name: "gemini",
    apiKey: "gemini-key",
  });
  const state = installFetchMock();
  const urls: string[] = [];
  const mocked = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    urls.push(String(input instanceof Request ? input.url : input));
    return mocked(input, init);
  }) as typeof fetch;

  // The model alias re-targets Gemini (native endpoint), never the "google" node.
  await embeddingService.createEmbeddingResponse({
    model: "google/gemini-embedding-2",
    input: "a",
  });
  assert.ok(urls.at(-1)?.startsWith("https://generativelanguage.googleapis.com/"), urls.at(-1));

  const response = await embeddingService.createEmbeddingResponse({
    model: "google/custom-embed",
    input: "b",
  });
  assert.equal(response.status, 200, await response.clone().text());
  const call = state.embeddingCalls.at(-1);
  assert.equal(call?.url, "https://google-node.example.test/v1/embeddings");
  assert.equal(call?.headers.get("authorization"), "Bearer node-token");
});

test("control: without an ollama provider_node, ollama/<model> still aliases to ollama-local", async () => {
  for (const apiKey of [undefined, "test-key"]) {
    await resetStorage();
    await seedOllamaPrefixNode(LAN_BASE_URL, "custom-embed");
    await seedCoexistingOllamaLocal(apiKey);
    const state = installFetchMock();
    const label = apiKey ? "keyed" : "keyless";
    const response = await postEmbeddings("ollama/embeddinggemma-2:latest");
    assert.equal(response.status, 200, `${label}: ${await response.clone().text()}`);
    const call = state.embeddingCalls.at(-1);
    assert.equal(call?.url, OLLAMA_EMBEDDINGS_URL, label);
    assert.equal(call?.headers.get("authorization"), apiKey ? `Bearer ${apiKey}` : null, label);
  }
});
