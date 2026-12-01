/**
 * Order-independent per-connection catalog merge + scoped wildcard surfaces (R5).
 *
 * Several active self-hosted hosts can advertise the same model id with different
 * endpoint/apiFormat/capability metadata. The active catalog used to keep whichever
 * connection row came first, so the surface a model served (and the metadata the
 * router/model-test runner read) depended on connection priority order. Wildcard
 * steps also ignored their `connectionId` / `allowedConnectionIds` pins.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ModelSurface } from "../../open-sse/services/modelEndpointPolicy.ts";
import type { SyncedAvailableModel } from "../../src/lib/db/models/synced.ts";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-catalog-merge-"));
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.APP_LOG_TO_FILE = "false";
process.env.REQUIRE_API_KEY = "false";
if (!process.env.API_KEY_SECRET) process.env.API_KEY_SECRET = "catalog-merge-test-secret";

const core = await import("../../src/lib/db/core.ts");
const apiKeysDb = await import("../../src/lib/db/apiKeys.ts");
const providersDb = await import("../../src/lib/db/providers.ts");
const modelsDb = await import("../../src/lib/db/models.ts");
const catalogModule = await import("../../src/lib/db/models/activeSyncedCatalog.ts");
const policy = await import("../../open-sse/services/modelEndpointPolicy.ts");
const providerWildcard = await import("../../open-sse/services/combo/providerWildcard.ts");
const modelTestRunner = await import("../../src/lib/api/modelTestRunner.ts");
const modelService = await import("../../src/sse/services/model.ts");
const { getModelInfoCore } = await import("../../open-sse/services/model.ts");
const { createProviderNode } = await import("../../src/lib/db/providers/nodes.ts");
const { isRegisteredImageModel } = await import("../../open-sse/config/imageRegistry.ts");

const PROVIDER = "ollama-local";
const SHARED = "shared-model:latest";
const SURFACES = ["chat", "embeddings", "images"] as const;
const ENDPOINTS: Record<ModelSurface, string> = {
  chat: "/v1/chat/completions",
  embeddings: "/v1/embeddings",
  images: "/v1/images/generations",
};
const originalFetch = globalThis.fetch;

type Row = SyncedAvailableModel;
type CatalogOptions = { surface?: ModelSurface; connectionIds?: Iterable<string> };
type CollectFn = (
  modelsByConnection: Record<string, Row[]>,
  connectionIds: Iterable<string>,
  options?: { providerId?: string | null; surface?: ModelSurface }
) => Row[];

const row = (id: string, extra: Partial<Row> = {}): Row => ({
  id,
  name: id,
  source: "imported",
  ...extra,
});
const tagged = (id: string, endpoints: string[], extra: Partial<Row> = {}) =>
  row(id, { supportedEndpoints: endpoints, ...extra });

async function resetStorage() {
  globalThis.fetch = originalFetch;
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

// ── pure merge helpers ──────────────────────────────────────────────────────

function collect(): CollectFn {
  const fn = (catalogModule as Record<string, unknown>).collectModelsForConnections;
  assert.equal(typeof fn, "function", "collectModelsForConnections must be exported");
  return fn as CollectFn;
}

/** One connection per row, in array order (= connection priority order). */
function collectRows(providerId: string, rows: Row[], surface?: ModelSurface): Row[] {
  const byConnection = Object.fromEntries(rows.map((entry, index) => [`host-${index}`, [entry]]));
  return collect()(byConnection, Object.keys(byConnection), {
    providerId,
    ...(surface ? { surface } : {}),
  });
}

function mergeOne(providerId: string, rows: Row[]): Row {
  const merged = collectRows(providerId, rows);
  assert.equal(merged.length, 1, JSON.stringify(merged));
  return merged[0];
}

function permutations<T>(items: T[]): T[][] {
  if (items.length <= 1) return [items];
  return items.flatMap((item, index) =>
    permutations([...items.slice(0, index), ...items.slice(index + 1)]).map((rest) => [
      item,
      ...rest,
    ])
  );
}

/** Merge every connection order; all orders must agree. Returns the shared result. */
function mergeAllOrders(providerId: string, rows: Row[]): Row {
  const results = permutations(rows).map((order) => mergeOne(providerId, order));
  for (const [index, result] of results.entries()) {
    assert.deepEqual(result, results[0], `order #${index} diverged from order #0`);
  }
  return results[0];
}

// ── DB helpers ──────────────────────────────────────────────────────────────

type HostOptions = { priority?: number; port?: number; active?: boolean; provider?: string };

async function createHost(name: string, models: Row[], options: HostOptions = {}) {
  const provider = options.provider ?? PROVIDER;
  const keyed = provider !== PROVIDER;
  const created = (await providersDb.createProviderConnection({
    provider,
    authType: keyed ? "apikey" : "none",
    // A distinct key per host: a shared key dedupes onto the existing connection.
    ...(keyed ? { apiKey: `sk-r5-${name.replace(/\W+/g, "-")}` } : {}),
    name,
    isActive: options.active ?? true,
    testStatus: "active",
    priority: options.priority ?? 1,
    providerSpecificData: { baseUrl: `http://127.0.0.1:${options.port ?? 18434}/v1` },
  })) as { id: string };
  await modelsDb.replaceSyncedAvailableModelsForConnection(provider, created.id, models);
  return created.id;
}

/** Seed two active hosts so that `first` is the higher-priority connection. */
async function seedOrdered(first: Row[], second: Row[]) {
  await resetStorage();
  const firstId = await createHost("first", first, { priority: 1, port: 18434 });
  const secondId = await createHost("second", second, { priority: 2, port: 18435 });
  return { firstId, secondId };
}

function activeCatalog(providerId: string, options?: CatalogOptions) {
  const getCatalog = catalogModule.getActiveSyncedCatalog as (
    providerId: string,
    options?: CatalogOptions
  ) => ReturnType<typeof catalogModule.getActiveSyncedCatalog>;
  return getCatalog(providerId, options);
}

async function expandRaw(entry: unknown, endpoint: string): Promise<unknown[]> {
  const expanded = await providerWildcard.expandProviderWildcardsInCombo(
    { id: "r5-combo", name: "r5-wildcard", models: [entry] },
    endpoint
  );
  return expanded.models as unknown[];
}

async function wildcardIds(entry: unknown, endpoint: string): Promise<string[]> {
  return (await expandRaw(entry, endpoint))
    .filter((step) => (step as { kind?: unknown }).kind === "model")
    .map((step) => String((step as { model?: unknown }).model))
    .sort();
}

/** Is SHARED served on each surface by the live catalog and by `ollama-local/*`? */
async function surfaceView(): Promise<Record<string, boolean>> {
  const view: Record<string, boolean> = {};
  for (const surface of SURFACES) {
    const catalog = await activeCatalog(PROVIDER, { surface });
    assert.equal(catalog.authoritative, true, `${surface}: catalog must stay authoritative`);
    view[`catalog:${surface}`] = catalog.models.some((model) => model.id === SHARED);
    const ids = await wildcardIds(`${PROVIDER}/*`, ENDPOINTS[surface]);
    view[`wildcard:${surface}`] = ids.includes(`${PROVIDER}/${SHARED}`);
  }
  return view;
}

function expectedView(served: readonly ModelSurface[]): Record<string, boolean> {
  const view: Record<string, boolean> = {};
  for (const surface of SURFACES) {
    view[`catalog:${surface}`] = served.includes(surface);
    view[`wildcard:${surface}`] = served.includes(surface);
  }
  return view;
}

type UpstreamCalls = string[];

function installUpstreamMock(): UpstreamCalls {
  const calls: UpstreamCalls = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input);
    calls.push(url);
    if (url.endsWith("/embeddings")) {
      return Response.json({
        object: "list",
        data: [{ object: "embedding", embedding: [0.1, 0.2], index: 0 }],
        usage: { prompt_tokens: 1, total_tokens: 1 },
      });
    }
    return Response.json({
      id: "chatcmpl-r5",
      object: "chat.completion",
      choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    });
  }) as typeof fetch;
  return calls;
}

// ── R5-1 tagged multi-surface pairs ─────────────────────────────────────────

const TAGGED_PAIRS: Array<{ other: "embeddings" | "images"; served: ModelSurface[] }> = [
  { other: "embeddings", served: ["chat", "embeddings"] },
  { other: "images", served: ["chat", "images"] },
];

test("R5-1 tagged pairs merge endpoints identically in both connection orders", () => {
  for (const { other } of TAGGED_PAIRS) {
    const merged = mergeAllOrders(PROVIDER, [tagged(SHARED, [other]), tagged(SHARED, ["chat"])]);
    assert.deepEqual(merged.supportedEndpoints, ["chat", other].sort(), other);
  }
});

test("R5-1 catalog surfaces and wildcard expansion are order-independent for tagged pairs", async () => {
  for (const { other, served } of TAGGED_PAIRS) {
    const orders = [
      [[tagged(SHARED, [other])], [tagged(SHARED, ["chat"])]],
      [[tagged(SHARED, ["chat"])], [tagged(SHARED, [other])]],
    ];
    for (const [first, second] of orders) {
      await seedOrdered(first, second);
      const label = `${first[0].supportedEndpoints} then ${second[0].supportedEndpoints}`;
      assert.deepEqual(await surfaceView(), expectedView(served), label);
    }
  }
});

test("R5-1 a surface with no matching live model stays authoritative (never fails open)", async () => {
  await createHost("embed-only", [tagged(SHARED, ["embeddings"])]);
  assert.deepEqual(await activeCatalog(PROVIDER, { surface: "chat" }), {
    authoritative: true,
    models: [],
  });
  const embeddings = await activeCatalog(PROVIDER, { surface: "embeddings" });
  assert.deepEqual(
    embeddings.models.map((model) => model.id),
    [SHARED]
  );
});

// ── R5-2 tagged + untagged legacy rows ──────────────────────────────────────

test("R5-2 a tagged + untagged (#11089) pair clears supportedEndpoints in both orders", () => {
  for (const endpoints of [["embeddings"], ["images"], ["chat"]]) {
    const merged = mergeAllOrders(PROVIDER, [tagged(SHARED, endpoints), row(SHARED)]);
    assert.equal(merged.supportedEndpoints, undefined, String(endpoints));
    assert.ok(!("supportedEndpoints" in merged), `${endpoints}: no lingering key`);
  }
});

test("R5-2 wildcard expansion keeps tagged + untagged models on every surface", async () => {
  for (const endpoints of [["embeddings"], ["images"], ["chat"]]) {
    for (const untaggedFirst of [true, false]) {
      const pair = [[tagged(SHARED, endpoints)], [row(SHARED)]];
      const [first, second] = untaggedFirst ? [pair[1], pair[0]] : pair;
      await seedOrdered(first, second);
      for (const surface of SURFACES) {
        const ids = await wildcardIds(`${PROVIDER}/*`, ENDPOINTS[surface]);
        assert.ok(
          ids.includes(`${PROVIDER}/${SHARED}`),
          `${endpoints} untaggedFirst=${untaggedFirst} ${surface}: ${ids}`
        );
      }
    }
  }
});

// ── R5-3 disabled siblings ──────────────────────────────────────────────────

test("R5-3 a disabled sibling never widens an active host's chat-only model", async () => {
  const shadows = [
    tagged(SHARED, ["embeddings"]),
    tagged(SHARED, ["images"]),
    row(SHARED, { apiFormat: "images-generations" }),
    row(SHARED),
  ];
  for (const shadow of shadows) {
    await resetStorage();
    await createHost("disabled B", [shadow], { priority: 1, port: 18435, active: false });
    await createHost("active A", [tagged(SHARED, ["chat"])], { priority: 2, port: 18434 });
    const label = JSON.stringify(shadow);

    const catalog = await activeCatalog(PROVIDER);
    assert.deepEqual(catalog.models, [tagged(SHARED, ["chat"])], label);
    const all = await catalogModule.getAllActiveSyncedModels();
    assert.deepEqual(all[PROVIDER], [tagged(SHARED, ["chat"])], label);
    assert.deepEqual(await surfaceView(), expectedView(["chat"]), label);
  }
});

// ── R5-4 OpenAI specialty models ────────────────────────────────────────────

test("R5-4 gpt-image-1 across 3 hosts (synthetic chat, images, untagged) never becomes chat", () => {
  const rows = [
    tagged("gpt-image-1", ["chat"]),
    tagged("gpt-image-1", ["images"]),
    row("gpt-image-1"),
  ];
  const merged = mergeAllOrders("openai", rows);
  assert.equal(policy.isChatSelectableModel("openai", merged), false, JSON.stringify(merged));
  assert.equal(policy.isModelSupportedOnSurface("openai", merged, "chat"), false);
  for (const order of permutations(rows)) {
    const images = collectRows("openai", order, "images").map((model) => model.id);
    assert.deepEqual(images, ["gpt-image-1"]);
    assert.deepEqual(collectRows("openai", order, "chat"), []);
  }
});

test("R5-4 sora-2 across 3 hosts (synthetic chat, videos, untagged) never becomes chat", () => {
  const merged = mergeAllOrders("openai", [
    tagged("sora-2", ["chat"]),
    tagged("sora-2", ["videos"]),
    row("sora-2"),
  ]);
  assert.equal(policy.isChatSelectableModel("openai", merged), false, JSON.stringify(merged));
});

test("R5-4 a synthetic chat tag never synthesizes a chat+images opt-in", () => {
  const merged = mergeAllOrders("openai", [
    tagged("gpt-image-1", ["chat"]),
    tagged("gpt-image-1", ["images"]),
  ]);
  assert.deepEqual(merged.supportedEndpoints, ["images"]);
  assert.equal(policy.isChatSelectableModel("openai", merged), false);
});

test("R5-4 an explicit chat+images opt-in survives an untagged sibling", () => {
  const merged = mergeAllOrders("openai", [
    tagged("gpt-image-1", ["chat", "images"]),
    row("gpt-image-1"),
  ]);
  assert.deepEqual(merged.supportedEndpoints, ["chat", "images"]);
  assert.equal(policy.isChatSelectableModel("openai", merged), true);
});

test("R5-4 a registered OpenAI image model's synthetic chat tag clears beside an untagged host", () => {
  for (const modelId of ["gpt-image-2", "dall-e-3"]) {
    assert.equal(isRegisteredImageModel("openai", modelId), true, modelId);
    const merged = mergeAllOrders("openai", [tagged(modelId, ["chat"]), row(modelId)]);
    assert.equal(merged.supportedEndpoints, undefined, modelId);
    assert.ok(!("supportedEndpoints" in merged), `${modelId}: no lingering key`);
    assert.equal(policy.isChatSelectableModel("openai", merged), false, modelId);
    assert.equal(policy.isModelSupportedOnSurface("openai", merged, "images"), true, modelId);
  }
});

// ── R5-5 registered image models (catalog.ts explicitlySupportsChat parity) ─

const IMAGE_PROVIDER = "huggingface";
const IMAGE_MODEL = "black-forest-labs/FLUX.1-dev";

test("R5-5 a registered image model keeps its explicit chat/responses tag", () => {
  assert.equal(isRegisteredImageModel(IMAGE_PROVIDER, IMAGE_MODEL), true);
  for (const endpoint of ["chat", "responses"]) {
    const merged = mergeAllOrders(IMAGE_PROVIDER, [
      tagged(IMAGE_MODEL, [endpoint]),
      row(IMAGE_MODEL),
    ]);
    assert.deepEqual(merged.supportedEndpoints, [endpoint], endpoint);
  }
});

test("R5-5 a registered image model's images-only tag still clears with an untagged sibling", () => {
  const merged = mergeAllOrders(IMAGE_PROVIDER, [
    tagged(IMAGE_MODEL, ["images"]),
    row(IMAGE_MODEL),
  ]);
  assert.equal(merged.supportedEndpoints, undefined);
});

// ── R5-6 apiFormat, model test runner, isFree ───────────────────────────────

test("R5-6 conflicting or partial non-chat apiFormats merge to undefined in both orders", () => {
  const pairs: Array<[string, string | undefined]> = [
    ["images-generations", "chat-completions"],
    ["embeddings", "chat-completions"],
    ["responses", "chat-completions"],
    ["images-generations", undefined],
    ["embeddings", undefined],
    ["video", undefined],
  ];
  for (const [left, right] of pairs) {
    const merged = mergeAllOrders(PROVIDER, [
      row(SHARED, { apiFormat: left }),
      row(SHARED, right ? { apiFormat: right } : {}),
    ]);
    assert.equal(merged.apiFormat, undefined, `${left} + ${right}`);
    assert.ok(!("apiFormat" in merged), `${left} + ${right}: no lingering key`);
  }
});

test("R5-6 a unanimous non-chat apiFormat is preserved", () => {
  const merged = mergeAllOrders(PROVIDER, [
    row(SHARED, { apiFormat: "images-generations" }),
    row(SHARED, { apiFormat: "images-generations" }),
  ]);
  assert.equal(merged.apiFormat, "images-generations");
});

test("R5-6 isFree fails closed on explicit paid evidence (#17121)", () => {
  const paid = mergeAllOrders(PROVIDER, [
    row(SHARED, { isFree: true }),
    row(SHARED, { isFree: false }),
  ]);
  assert.equal(paid.isFree, false);
  const free = mergeAllOrders(PROVIDER, [row(SHARED, { isFree: true }), row(SHARED)]);
  assert.equal(free.isFree, true);
});

const IMAGE_ROW = tagged(SHARED, ["images"], { apiFormat: "images-generations" });

function testSharedUnpinned() {
  return modelTestRunner.runSingleModelTest({
    providerId: PROVIDER,
    modelId: SHARED,
    timeoutMs: 10_000,
  });
}

test("R5-6 an unpinned model test dispatches chat when any active host serves chat", async () => {
  for (const imagesFirst of [true, false]) {
    await resetStorage();
    await createHost("images A", [IMAGE_ROW], { priority: imagesFirst ? 1 : 2, port: 18434 });
    await createHost("chat B", [tagged(SHARED, ["chat"])], {
      priority: imagesFirst ? 2 : 1,
      port: 18435,
    });
    const calls = installUpstreamMock();
    const result = await testSharedUnpinned();
    const label = `imagesFirst=${imagesFirst}: ${JSON.stringify(result)} ${calls}`;
    assert.notEqual(result.skipped, true, label);
    assert.notEqual(result.httpStatus, 422, label);
    assert.ok(calls.includes("http://127.0.0.1:18435/v1/chat/completions"), label);
    assert.equal(result.status, "ok", label);
  }
});

test("R5-6 an unpinned model test still skips (422) when every host is image-only", async () => {
  await createHost("images A", [IMAGE_ROW], { priority: 1, port: 18434 });
  await createHost("images B", [IMAGE_ROW], { priority: 2, port: 18435 });
  const calls = installUpstreamMock();
  const result = await testSharedUnpinned();
  assert.equal(result.skipped, true, JSON.stringify(result));
  assert.equal(result.httpStatus, 422);
  assert.equal(calls.length, 0, "an image-only model must never be dispatched");
});

// ── R5-7 responses + thinking/capability metadata backfill ──────────────────

const PLAIN_ROW = row(SHARED, {
  supportsThinking: false,
  supportsTools: false,
  supportsVideo: false,
});
const RICH_ROW: Row = {
  id: SHARED,
  name: "Descriptive Model",
  source: "imported",
  apiFormat: "responses",
  supportedThinkingEfforts: ["low", "high"],
  defaultThinkingEffort: "high",
  supportsThinking: true,
  alwaysThinking: true,
  supportsVision: true,
  supportsTools: true,
  supportsVideo: true,
  inputTokenLimit: 128000,
  outputTokenLimit: 16384,
};

test("R5-7 merged entries backfill responses + thinking/capability metadata in both orders", () => {
  const merged = mergeAllOrders(PROVIDER, [PLAIN_ROW, RICH_ROW]);
  assert.deepEqual(merged, RICH_ROW);
});

test("R5-7 getModelInfo resolves responses + effort suffixes identically in both orders", async () => {
  for (const plainFirst of [true, false]) {
    const [first, second] = plainFirst ? [PLAIN_ROW, RICH_ROW] : [RICH_ROW, PLAIN_ROW];
    await seedOrdered([first], [second]);
    const label = `plainFirst=${plainFirst}`;

    const info = (await modelService.getModelInfo(`${PROVIDER}/${SHARED}`)) as Record<
      string,
      unknown
    >;
    assert.equal(info.model, SHARED, `${label}: ${JSON.stringify(info)}`);
    assert.equal(info.apiFormat, "responses", `${label}: ${JSON.stringify(info)}`);
    assert.deepEqual(info.supportedThinkingEfforts, ["low", "high"], label);
    assert.equal(info.supportsThinking, true, label);

    const effort = (await modelService.getModelInfo(`${PROVIDER}/${SHARED}-high`)) as Record<
      string,
      unknown
    >;
    assert.equal(effort.model, SHARED, `${label}: ${JSON.stringify(effort)}`);
    assert.equal(effort.resolvedThinkingEffort, "high", `${label}: ${JSON.stringify(effort)}`);
  }
});

// ── R7 [P2-3] a chat apiFormat survives a non-chat sibling ──────────────────

const RESPONSES_CHAT = tagged(SHARED, ["chat"], { apiFormat: "responses" });
const NON_CHAT_SIBLINGS = [
  tagged(SHARED, ["embeddings"], { apiFormat: "embeddings" }),
  tagged(SHARED, ["images"], { apiFormat: "images-generations" }),
];

test("R7 [P2-3] a chat apiFormat survives a non-chat sibling's apiFormat in both orders", () => {
  for (const sibling of NON_CHAT_SIBLINGS) {
    const merged = mergeAllOrders(PROVIDER, [RESPONSES_CHAT, sibling]);
    assert.equal(merged.apiFormat, "responses", JSON.stringify(sibling));
  }
});

test("R7 [P2-3] the active catalog and getModelInfo keep the chat apiFormat in both orders", async () => {
  for (const sibling of NON_CHAT_SIBLINGS) {
    for (const chatFirst of [true, false]) {
      const [first, second] = chatFirst ? [RESPONSES_CHAT, sibling] : [sibling, RESPONSES_CHAT];
      await seedOrdered([first], [second]);
      const label = `${sibling.apiFormat} chatFirst=${chatFirst}`;
      const catalog = await activeCatalog(PROVIDER);
      const merged = catalog.models.find((model) => model.id === SHARED);
      assert.equal(merged?.apiFormat, "responses", `${label}: ${JSON.stringify(merged)}`);
      const info = (await modelService.getModelInfo(`${PROVIDER}/${SHARED}`)) as Record<
        string,
        unknown
      >;
      assert.equal(info.apiFormat, "responses", `${label}: ${JSON.stringify(info)}`);
    }
  }
});

test("R7 [P2-3] control: conflicting chat apiFormats still clear in both orders", () => {
  const completions = tagged(SHARED, ["chat"], { apiFormat: "chat-completions" });
  const merged = mergeAllOrders(PROVIDER, [RESPONSES_CHAT, completions]);
  assert.equal(merged.apiFormat, undefined);
  assert.ok(!("apiFormat" in merged), "no lingering key");
});

// ── R9 [P1] Ollama `:latest` alias symmetry for bare chat inference ─────────

const GEMMA = "gemma-my-local";
const inferChat = async (modelId: string) =>
  (await getModelInfoCore(modelId, null)) as Record<string, unknown>;
const reconcileOllama = (modelId: string) =>
  catalogModule.reconcileProvidersWithActiveSyncedCatalog([PROVIDER], modelId);

test("[P1] a bare id and its :latest alias infer the Ollama chat host, never Gemini", async () => {
  const cases: Array<[Row[], Row[], string]> = [
    [[tagged(`${GEMMA}:latest`, ["chat"])], [tagged(GEMMA, ["embeddings"])], GEMMA],
    [[tagged(GEMMA, ["chat"])], [], `${GEMMA}:latest`],
  ];
  for (const [hostA, hostB, requested] of cases) {
    await resetStorage();
    await createHost("gemini", [], { provider: "gemini" });
    await createHost("A", hostA, { port: 18434 });
    if (hostB.length > 0) await createHost("B", hostB, { priority: 2, port: 18435 });
    const info = await inferChat(requested);
    assert.equal(info.provider, PROVIDER, `${requested}: ${JSON.stringify(info)}`);
  }
});

test("[P1] live-catalog reconciliation matches the :latest alias only on the chat surface", async () => {
  // Controls: an embeddings-only alias rejects; a non-Ollama `:latest` never aliases.
  await createHost("gemini", [], { provider: "gemini" });
  await createHost("vllm", [tagged(`${GEMMA}:latest`, ["chat"])], { provider: "vllm" });
  await createHost("A", [tagged(`${GEMMA}:latest`, ["embeddings"])]);
  assert.deepEqual(await modelsDb.getActiveProvidersWithSyncedModel(GEMMA), []);
  const rejected = await inferChat(GEMMA);
  assert.equal(rejected.errorType, "model_not_found", JSON.stringify(rejected));
  assert.deepEqual((await reconcileOllama(GEMMA)).excludedProviders, [PROVIDER]);

  await resetStorage();
  await createHost("A", [tagged(`${GEMMA}:latest`, ["chat"]), tagged("encoder", ["embeddings"])]);
  assert.deepEqual((await reconcileOllama(GEMMA)).providers, [PROVIDER]);
  assert.deepEqual((await reconcileOllama("encoder")).excludedProviders, [PROVIDER]);
});

// ── R5-8 wildcard connection scoping ────────────────────────────────────────

const wildcard = (extra: Record<string, unknown> = {}) => ({
  kind: "provider-wildcard",
  providerId: PROVIDER,
  modelPattern: "*",
  ...extra,
});

async function seedScopedHosts() {
  const hostA = await createHost("chat-a", [tagged("chat-a", ["chat"]), tagged(SHARED, ["chat"])], {
    priority: 1,
    port: 18434,
  });
  const hostB = await createHost(
    "embed-b",
    [tagged("embed-b", ["embeddings"]), tagged(SHARED, ["embeddings"])],
    { priority: 2, port: 18435 }
  );
  const hostC = await createHost("disabled-c", [tagged("disabled-c", ["chat"])], {
    priority: 3,
    port: 18436,
    active: false,
  });
  return { hostA, hostB, hostC };
}

const ids = (...models: string[]) => models.map((model) => `${PROVIDER}/${model}`).sort();

async function assertKeepsOriginal(entry: unknown, endpoint: string, label: string) {
  assert.deepEqual(await expandRaw(entry, endpoint), [entry], label);
}

test("R5-8 a connectionId-pinned wildcard expands only that host's surface models", async () => {
  const { hostA } = await seedScopedHosts();
  const pinned = wildcard({ connectionId: hostA });
  assert.deepEqual(await wildcardIds(pinned, ENDPOINTS.chat), ids("chat-a", SHARED));
  await assertKeepsOriginal(pinned, ENDPOINTS.embeddings, "host A serves no embeddings");
  assert.deepEqual(await wildcardIds(wildcard(), ENDPOINTS.chat), ids("chat-a", SHARED));
});

test("R5-8 allowedConnectionIds scopes the wildcard and intersects with connectionId", async () => {
  const { hostA, hostB } = await seedScopedHosts();
  const allowedB = wildcard({ allowedConnectionIds: [hostB] });
  assert.deepEqual(await wildcardIds(allowedB, ENDPOINTS.embeddings), ids("embed-b", SHARED));
  await assertKeepsOriginal(allowedB, ENDPOINTS.chat, "host B serves no chat");

  const both = wildcard({ connectionId: hostA, allowedConnectionIds: [hostA, hostB] });
  assert.deepEqual(await wildcardIds(both, ENDPOINTS.chat), ids("chat-a", SHARED));
  await assertKeepsOriginal(both, ENDPOINTS.embeddings, "intersection is host A only");

  const contradictory = wildcard({ connectionId: hostA, allowedConnectionIds: [hostB] });
  for (const surface of SURFACES) {
    await assertKeepsOriginal(contradictory, ENDPOINTS[surface], `contradictory ${surface}`);
  }
});

test("R5-8 a disabled or unknown pin never leaks active siblings or static models", async () => {
  const { hostC } = await seedScopedHosts();
  for (const pin of [hostC, "missing-conn-id"]) {
    assert.deepEqual(await activeCatalog(PROVIDER, { connectionIds: [pin] }), {
      authoritative: true,
      models: [],
    });
    await assertKeepsOriginal(wildcard({ connectionId: pin }), ENDPOINTS.chat, pin);
  }
});

test("R5-8 a disabled/unknown pin on a built-in authoritative provider never leaks static models", async () => {
  const live = tagged("gpt-5.6", ["chat"]);
  const options = { provider: "openai" };
  const activeId = await createHost("openai A", [live], { ...options, priority: 1 });
  const disabledId = await createHost("openai B", [live], { ...options, active: false });

  assert.deepEqual((await activeCatalog("openai", { connectionIds: [activeId] })).models, [live]);
  for (const pin of [disabledId, "missing-conn-id"]) {
    assert.deepEqual(await activeCatalog("openai", { connectionIds: [pin] }), {
      authoritative: true,
      models: [],
    });
    const entry = { kind: "provider-wildcard", providerId: "openai", modelPattern: "*" };
    const pinned = { ...entry, connectionId: pin };
    assert.deepEqual(await expandRaw(pinned, ENDPOINTS.chat), [pinned], pin);
  }
});

test("R5-8 the provider_nodes fallback filters its non-authoritative catalog by surface", async () => {
  const nodeId = "openai-compatible-r5-node";
  await createProviderNode({
    id: nodeId,
    type: "openai-compatible",
    name: "R5 node",
    prefix: "r5node",
    apiType: "chat",
    baseUrl: "http://127.0.0.1:18440/v1",
  });
  const chatOnly = tagged("node-chat", ["chat"]);
  await modelsDb.replaceSyncedAvailableModelsForConnection(nodeId, nodeId, [
    chatOnly,
    tagged("node-embed", ["embeddings"]),
  ]);
  assert.deepEqual(await activeCatalog(nodeId, { surface: "chat" }), {
    authoritative: false,
    models: [chatOnly],
  });
});
