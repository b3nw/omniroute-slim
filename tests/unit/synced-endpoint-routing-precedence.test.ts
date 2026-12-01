/**
 * Synced endpoint routing precedence (R7 — Codex Round 6 findings).
 *
 * - [P1] a disabled/inactive local host fails closed: no keyless localhost fallback;
 * - [P2-2] built-in embedding aliases (jina/voyage/lm-studio) win over provider_nodes,
 *   while a configured "ollama" node still wins over the ollama -> ollama-local alias;
 * - [P2-4] a pinned model test prefers the pinned host's synced metadata over
 *   provider-wide imported custom rows (a manual override still wins);
 * - [P2-5] synced LM Studio base URLs normalize to `/v1/embeddings`;
 * - [P2-6] a persisted `images-generations` tag serves the images surface.
 *
 * R8 (Codex Round 7): [P1] a local non-chat id never falls into the gpt-/claude-/
 * gemini- prefix fallbacks; [P2-2] Ollama `:latest` aliases match synced endpoint
 * routes; [P2-4] auto/* fallback pools drop known non-chat default models.
 *
 * R9 (Codex Round 8): [P2-2] `team/encoder` never matches a bare `encoder` host;
 * [P2-3] reverse-proxy path prefixes survive; [P2-4] per-host chat eligibility.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-synced-precedence-"));
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.APP_LOG_TO_FILE = "false";
process.env.REQUIRE_API_KEY = "false";
if (!process.env.API_KEY_SECRET) process.env.API_KEY_SECRET = "synced-precedence-test-secret";

const core = await import("../../src/lib/db/core.ts");
const apiKeysDb = await import("../../src/lib/db/apiKeys.ts");
const providersDb = await import("../../src/lib/db/providers.ts");
const modelsDb = await import("../../src/lib/db/models.ts");
const auth = await import("../../src/sse/services/auth.ts");
const embeddingService = await import("../../src/lib/embeddings/service.ts");
const embeddingRegistry = await import("../../open-sse/config/embeddingRegistry.ts");
const imagesRoute = await import("../../src/app/api/v1/images/generations/route.ts");
const modelTestRunner = await import("../../src/lib/api/modelTestRunner.ts");
const syncedRouting = await import("../../src/lib/providerModels/syncedEndpointRouting.ts");
const { createProviderNode } = await import("../../src/lib/db/providers/nodes.ts");
const { getModelInfoCore } = await import("../../open-sse/services/model.ts");
const virtualFactory = await import("../../open-sse/services/autoCombo/virtualFactory.ts");
const chatPoolFilter = await import("../../open-sse/services/autoCombo/chatPoolModelFilter.ts");
const { buildSelfHostedModelCandidates } =
  await import("../../src/lib/providerModels/localModelCandidates.ts");

const originalFetch = globalThis.fetch;

type SyncedEntry = { id: string; name?: string; apiFormat?: string; supportedEndpoints?: string[] };
type HostOptions = {
  active?: boolean;
  testStatus?: string;
  priority?: number;
  apiKey?: string;
  defaultModel?: string;
};

const chat = (id: string): SyncedEntry => ({ id, name: id, supportedEndpoints: ["chat"] });
const embedding = (id: string): SyncedEntry => ({
  id,
  name: id,
  apiFormat: "embeddings",
  supportedEndpoints: ["embeddings"],
});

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

/** Record every upstream URL: embeddings and images answer 200, the rest a chat reply. */
function installUpstreamMock(authorizations: Array<string | null> = []): string[] {
  const urls: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    urls.push(url);
    const headers = init?.headers ?? (input instanceof Request ? input.headers : undefined);
    authorizations.push(new Headers(headers).get("authorization"));
    if (url.endsWith("/embeddings")) {
      return Response.json({
        object: "list",
        data: [{ object: "embedding", embedding: [0.1, 0.2], index: 0 }],
        usage: { prompt_tokens: 1, total_tokens: 1 },
      });
    }
    if (url.includes("/images/")) {
      return Response.json({ created: 1, data: [{ url: "https://img.example.test/a.png" }] });
    }
    return Response.json({
      id: "chatcmpl-r7",
      object: "chat.completion",
      choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    });
  }) as typeof fetch;
  return urls;
}

async function createHost(
  provider: string,
  name: string,
  baseUrl: string,
  models: SyncedEntry[] | null,
  options: HostOptions = {}
): Promise<string> {
  const created = (await providersDb.createProviderConnection({
    provider,
    authType: options.apiKey ? "apikey" : "none",
    ...(options.apiKey ? { apiKey: options.apiKey } : {}),
    name,
    isActive: options.active ?? true,
    testStatus: options.testStatus ?? "active",
    priority: options.priority ?? 1,
    ...(options.defaultModel ? { defaultModel: options.defaultModel } : {}),
    providerSpecificData: { baseUrl },
  })) as { id: string };
  if (models) {
    await modelsDb.replaceSyncedAvailableModelsForConnection(provider, created.id, models);
  }
  return created.id;
}

function embed(model: string, options: Record<string, unknown> = {}) {
  return embeddingService.createEmbeddingResponse({ model, input: "hello" }, options);
}

async function assertBlocked(model: string, status: number, urls: string[], label = model) {
  const response = await embed(model);
  const text = await response.clone().text();
  assert.equal(response.status, status, `${label}: ${text}`);
  assert.deepEqual(urls, [], `${label}: never dispatched (no keyless localhost fallback)`);
}

function selectedId(selected: unknown): string | null {
  if (!selected || typeof selected !== "object") return null;
  const id = (selected as { connectionId?: unknown }).connectionId;
  return typeof id === "string" ? id : null;
}

// ── [P1] disabled local hosts fail closed ───────────────────────────────────

const OLLAMA_LAN = "http://192.168.50.10:11434/v1";
const LMSTUDIO_LAN = "http://192.168.50.11:1234/v1";

test("[P1] a single disabled ollama-local host fails closed (active and expired)", async () => {
  for (const testStatus of ["active", "expired"]) {
    await resetStorage();
    await createHost("ollama-local", "disabled", OLLAMA_LAN, [embedding("embed-a")], {
      active: false,
      testStatus,
    });
    const urls = installUpstreamMock();
    await assertBlocked("ollama-local/embed-a", 400, urls, `testStatus=${testStatus}`);
  }
});

test("[P1] a single disabled lm-studio host fails closed for lm-studio/ and lmstudio/", async () => {
  await createHost("lm-studio", "disabled", LMSTUDIO_LAN, [embedding("lm-embed")], {
    active: false,
  });
  const urls = installUpstreamMock();
  for (const prefix of ["lm-studio", "lmstudio"]) {
    await assertBlocked(`${prefix}/lm-embed`, 400, urls);
  }
});

test("[P1] a disabled advertiser beside an active non-advertising host fails closed", async () => {
  await createHost("ollama-local", "disabled A", OLLAMA_LAN, [embedding("embed-a")], {
    active: false,
  });
  await createHost("ollama-local", "active B", "http://192.168.50.12:11434/v1", [
    embedding("embed-other"),
  ]);
  const urls = installUpstreamMock();
  await assertBlocked("ollama-local/embed-a", 400, urls);
});

test("[P1] a disabled advertiser beside an expired chat-only host returns 401", async () => {
  await createHost("ollama-local", "disabled A", OLLAMA_LAN, [embedding("embed-a")], {
    active: false,
  });
  await createHost("ollama-local", "expired B", "http://192.168.50.12:11434/v1", [chat("gemma")], {
    testStatus: "expired",
  });
  const urls = installUpstreamMock();
  await assertBlocked("ollama-local/embed-a", 401, urls);
});

test("[P1] control: an unconfigured ollama-local still uses the keyless localhost default", async () => {
  const urls = installUpstreamMock();
  const response = await embed("ollama-local/nomic-embed-text");
  assert.equal(response.status, 200, await response.clone().text());
  assert.deepEqual(urls, ["http://localhost:11434/v1/embeddings"]);
});

function postImage(model: string) {
  return imagesRoute.POST(
    new Request("http://localhost/v1/images/generations", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model, prompt: "a red cube" }),
    }),
    {}
  );
}

test("[P1] /v1/images/generations fails closed on a single disabled local host", async () => {
  await createHost(
    "ollama-local",
    "disabled images",
    OLLAMA_LAN,
    [
      { id: "flux-a", name: "flux-a", supportedEndpoints: ["images"] },
      { id: "flux-b", name: "flux-b", supportedEndpoints: ["images-generations"] },
    ],
    { active: false }
  );
  const urls = installUpstreamMock();
  for (const model of ["ollama-local/flux-a", "ollama-local/flux-b"]) {
    const response = await postImage(model);
    const text = await response.clone().text();
    assert.equal(response.status, 400, `${model}: ${text}`);
    assert.match(text, /No active connection for image provider/, `${model}: ${text}`);
  }
  assert.deepEqual(urls, []);
});

// ── [P2-2] built-in embedding aliases vs provider_node prefixes ─────────────

const NODE_PREFIXES = ["jina", "voyage", "lm-studio", "ollama"];
const lanNodeUrl = (index: number) => `http://192.168.60.${index + 10}:9000/v1`;
const remoteNodeUrl = (prefix: string) => `https://${prefix}-node.example.test/v1`;

function dynamicNode(prefix: string, baseUrl: string) {
  const row = { prefix, name: `${prefix} node`, baseUrl, apiType: "embeddings" };
  return embeddingRegistry.buildDynamicEmbeddingProvider(row);
}

test("[P2-2] parseEmbeddingModel resolves built-in aliases before provider_nodes", () => {
  const { parseEmbeddingModel } = embeddingRegistry;
  const lan = NODE_PREFIXES.map((prefix, index) => dynamicNode(prefix, lanNodeUrl(index)));
  const cases: Array<[string, string, string]> = [
    ["jina/jina-embeddings-v3", "jina-ai", "jina-embeddings-v3"],
    ["voyage/voyage-3", "voyage-ai", "voyage-3"],
    ["lm-studio/my-embed", "lmstudio", "my-embed"],
  ];
  for (const [modelStr, provider, model] of cases) {
    assert.deepEqual(parseEmbeddingModel(modelStr, lan), { provider, model }, modelStr);
    assert.deepEqual(parseEmbeddingModel(modelStr), { provider, model }, `${modelStr} no nodes`);
  }
  // Control: a configured "ollama" node still wins over the ollama -> ollama-local alias.
  assert.deepEqual(parseEmbeddingModel("ollama/nomic-embed-text", lan), {
    provider: "ollama",
    model: "nomic-embed-text",
  });
  assert.deepEqual(parseEmbeddingModel("ollama/nomic-embed-text"), {
    provider: "ollama-local",
    model: "nomic-embed-text",
  });
});

async function seedAliasNodes(remote: boolean) {
  for (const [index, prefix] of NODE_PREFIXES.entries()) {
    const baseUrl = remote ? remoteNodeUrl(prefix) : lanNodeUrl(index);
    const node = (await createProviderNode({
      type: "openai-compatible-embeddings",
      name: `${prefix} node`,
      prefix,
      apiType: "embeddings",
      baseUrl,
    })) as { id: string };
    if (!remote) continue;
    await providersDb.createProviderConnection({
      provider: node.id,
      authType: "apikey",
      apiKey: `${prefix}-node-token`,
      name: `${prefix} node connection`,
      isActive: true,
      testStatus: "active",
      priority: 1,
    });
  }
  const keyed = { authType: "apikey", isActive: true, testStatus: "active", priority: 1 };
  await providersDb.createProviderConnection({
    ...keyed,
    provider: "jina-ai",
    name: "jina",
    apiKey: "jina-key",
  });
  await providersDb.createProviderConnection({
    ...keyed,
    provider: "voyage-ai",
    name: "voyage",
    apiKey: "voyage-key",
  });
  await createHost("lm-studio", "lm studio", "http://192.168.61.9:1234/v1", null);
}

test("[P2-2] createEmbeddingResponse never lets a provider_node hijack a built-in alias", async () => {
  for (const remote of [false, true]) {
    await resetStorage();
    await seedAliasNodes(remote);
    const urls = installUpstreamMock();
    const cases: Array<[string, string]> = [
      ["jina/jina-embeddings-v3", "https://api.jina.ai/v1/embeddings"],
      ["voyage/voyage-3", "https://api.voyageai.com/v1/embeddings"],
      ["lm-studio/my-embed", "http://192.168.61.9:1234/v1/embeddings"],
      [
        "ollama/nomic-embed-text",
        remote ? `${remoteNodeUrl("ollama")}/embeddings` : `${lanNodeUrl(3)}/embeddings`,
      ],
    ];
    for (const [model, expectedUrl] of cases) {
      urls.length = 0;
      const label = `${remote ? "remote" : "LAN"} ${model}`;
      const response = await embed(model);
      assert.equal(response.status, 200, `${label}: ${await response.clone().text()}`);
      assert.deepEqual(urls, [expectedUrl], label);
    }
  }
});

// ── [P2-4] pinned model test metadata precedence ────────────────────────────

const VLLM = "vllm";
const SHARED = "shared-m";
const vllmUrl = (port: number) => `http://127.0.0.1:${port}/v1`;

function writeCustomModels(provider: string, models: Array<Record<string, unknown>>) {
  core
    .getDbInstance()
    .prepare(
      "INSERT OR REPLACE INTO key_value (namespace, key, value) VALUES ('customModels', ?, ?)"
    )
    .run(provider, JSON.stringify(models));
}

async function seedVllmHosts(source: string) {
  const hostA = await createHost(VLLM, "A", vllmUrl(18501), [embedding(SHARED)], {
    apiKey: "sk-vllm-a",
  });
  const hostB = await createHost(VLLM, "B", vllmUrl(18502), [chat(SHARED)], {
    apiKey: "sk-vllm-b",
  });
  const hostC = await createHost(VLLM, "C", vllmUrl(18503), [{ id: SHARED }], {
    apiKey: "sk-vllm-c",
  });
  const custom = { id: SHARED, source, supportedEndpoints: ["embeddings"] };
  writeCustomModels(VLLM, [
    source === "imported" ? { ...custom, apiFormat: "embeddings" } : custom,
  ]);
  return { hostA, hostB, hostC };
}

function testPinned(connectionId: string) {
  return modelTestRunner.runSingleModelTest({
    providerId: VLLM,
    modelId: SHARED,
    connectionId,
    timeoutMs: 10_000,
  });
}

test("[P2-4] a pinned model test prefers the host's synced metadata over imported custom rows", async () => {
  const { hostB, hostC } = await seedVllmHosts("imported");
  const urls = installUpstreamMock();
  const pins: Array<[string, string, number]> = [
    ["chat-tagged B", hostB, 18502],
    ["untagged C", hostC, 18503],
  ];
  for (const [label, hostId, port] of pins) {
    urls.length = 0;
    const result = await testPinned(hostId);
    const detail = `${label}: ${JSON.stringify(result)} ${urls}`;
    assert.ok(!urls.some((url) => url.endsWith("/embeddings")), detail);
    assert.ok(urls.includes(`${vllmUrl(port)}/chat/completions`), detail);
    assert.equal(result.status, "ok", detail);
  }
});

test("[P2-4] control: a manual custom override still wins for a pinned model test", async () => {
  const { hostB } = await seedVllmHosts("manual");
  const urls = installUpstreamMock();
  const result = await testPinned(hostB);
  const detail = `${JSON.stringify(result)} ${urls}`;
  assert.ok(!urls.some((url) => url.includes("/chat/completions")), detail);
});

// ── [P2-5] synced LM Studio URL normalization ───────────────────────────────

test("[P2-5] synced lm-studio embeddings normalize every configured baseUrl shape", async () => {
  const baseUrls = [
    "http://192.168.1.50:1234/v1/chat/completions",
    "http://192.168.1.50:1234/api/chat",
    "http://192.168.1.50:1234/v1",
    "http://192.168.1.50:1234",
    "http://192.168.1.50:1234/v1/embeddings",
  ];
  for (const baseUrl of baseUrls) {
    await resetStorage();
    await createHost("lm-studio", "lm", baseUrl, [embedding("lm-embed")]);
    const urls = installUpstreamMock();
    for (const prefix of ["lm-studio", "lmstudio"]) {
      urls.length = 0;
      const label = `${baseUrl} ${prefix}`;
      const response = await embed(`${prefix}/lm-embed`);
      assert.equal(response.status, 200, `${label}: ${await response.clone().text()}`);
      assert.deepEqual(urls, ["http://192.168.1.50:1234/v1/embeddings"], label);
    }
  }
});

// ── [P2-6] persisted "images-generations" tags ──────────────────────────────

test("[P2-6] an images-generations tag selects the self-hosted image host", async () => {
  const provider = "ollama-local";
  const hostId = await createHost(provider, "images", "http://127.0.0.1:18520/v1", [
    { id: "img-a", name: "img-a", supportedEndpoints: ["images"] },
    { id: "img-b", name: "img-b", supportedEndpoints: ["images-generations"] },
  ]);
  for (const model of ["img-a", "img-b"]) {
    const selected = await auth.getProviderCredentials(provider, null, null, model, {
      surface: "images",
    });
    assert.equal(selectedId(selected), hostId, model);
    assert.deepEqual(
      await syncedRouting.resolveLocalSyncedEndpointRoute(`${provider}/${model}`, "images"),
      { provider, model, connectionIds: [hostId] },
      model
    );
  }
});

// ── R8 [P1] local non-chat ids never fall into provider prefix fallbacks ───

async function createCloudConnection(provider: string) {
  await providersDb.createProviderConnection({
    provider,
    authType: "apikey",
    apiKey: `sk-${provider}-r8`,
    name: `${provider} r8`,
    isActive: true,
    testStatus: "active",
  });
}

async function inferChat(modelId: string): Promise<Record<string, unknown>> {
  return (await getModelInfoCore(modelId, null)) as Record<string, unknown>;
}

async function assertChatNotFound(modelId: string, label = modelId) {
  const info = await inferChat(modelId);
  assert.equal(info.provider, null, `${label}: ${JSON.stringify(info)}`);
  assert.equal(info.errorType, "model_not_found", `${label}: ${JSON.stringify(info)}`);
}

test("[P1] a local embeddings-only gpt-* id never falls back to OpenAI", async () => {
  for (const syncedId of ["gpt-local-encoder", "gpt-local-encoder:latest"]) {
    await resetStorage();
    await createCloudConnection("openai");
    await createHost("ollama-local", "ollama", OLLAMA_LAN, [embedding(syncedId)]);
    await assertChatNotFound("gpt-local-encoder", `synced ${syncedId}`);
  }
});

test("[P1] local embeddings-only claude-/gemini-/gemma- ids never reach Anthropic or Gemini", async () => {
  await createCloudConnection("anthropic");
  await createCloudConnection("gemini");
  const ids = ["claude-local-embed", "gemini-local-embed", "gemma-local-embed"];
  await createHost("ollama-local", "ollama", OLLAMA_LAN, ids.map(embedding));
  for (const id of ids) await assertChatNotFound(id);
});

test("[P1] controls: unknown, chat-tagged and disabled-only ids keep their routes", async () => {
  await createCloudConnection("openai");
  await createHost("ollama-local", "ollama", OLLAMA_LAN, [chat("gpt-local-chat")]);
  await createHost(
    "ollama-local",
    "disabled",
    "http://192.168.50.12:11434/v1",
    [embedding("gpt-disabled-only")],
    { active: false }
  );
  assert.equal((await inferChat("gpt-future-99")).provider, "openai");
  assert.equal((await inferChat("gpt-local-chat")).provider, "ollama-local");
  assert.equal((await inferChat("gpt-disabled-only")).provider, "openai");
});

// ── R8 [P2-2] Ollama `:latest` aliases on synced endpoint routes ────────────

const KEYED_OLLAMA = "http://127.0.0.1:18530/v1";

test("[P2-2] a keyed ollama host serving nomic-embed-text:latest answers both aliases", async () => {
  const hostId = await createHost(
    "ollama-local",
    "keyed",
    KEYED_OLLAMA,
    [embedding("nomic-embed-text:latest")],
    { apiKey: "sk-ollama-key" }
  );
  for (const model of ["ollama/nomic-embed-text", "ollama-local/nomic-embed-text"]) {
    const route = await syncedRouting.resolveLocalSyncedEndpointRoute(model, "embeddings");
    assert.deepEqual(route?.connectionIds, [hostId], `${model}: ${JSON.stringify(route)}`);
    const authorizations: Array<string | null> = [];
    const urls = installUpstreamMock(authorizations);
    const response = await embed(model);
    assert.equal(response.status, 200, `${model}: ${await response.clone().text()}`);
    assert.deepEqual(urls, [`${KEYED_OLLAMA}/embeddings`], model);
    assert.deepEqual(authorizations, ["Bearer sk-ollama-key"], model);
  }
});

test("[P2-2] a disabled keyed ollama :latest host fails closed for the bare alias", async () => {
  await createHost("ollama-local", "keyed", KEYED_OLLAMA, [embedding("nomic-embed-text:latest")], {
    apiKey: "sk-ollama-key",
    active: false,
  });
  const route = await syncedRouting.resolveLocalSyncedEndpointRoute(
    "ollama/nomic-embed-text",
    "embeddings"
  );
  assert.equal(route?.blockedByDisabledHost, true, JSON.stringify(route));
  const urls = installUpstreamMock();
  await assertBlocked("ollama/nomic-embed-text", 400, urls);
});

// ── R8 [P2-4] auto/* fallback pools drop known non-chat defaults ────────────

test("[P2-4] auto/* fallback pools exclude a synced embeddings-only default model", async () => {
  await createHost(VLLM, "encoder", vllmUrl(18540), [embedding("encoder-a")], {
    apiKey: "sk-vllm-encoder",
    defaultModel: "encoder-a",
  });
  await createHost(VLLM, "chat", vllmUrl(18541), null, {
    apiKey: "sk-vllm-chat",
    defaultModel: "chat-default",
  });
  const prepared = await virtualFactory.prepareVirtualAutoComboInputs();
  const modelStrs = [...prepared.regularCandidates, ...prepared.familyCandidates]
    .filter((candidate) => candidate.provider === VLLM)
    .map((candidate) => candidate.modelStr);
  assert.ok(!modelStrs.includes(`${VLLM}/encoder-a`), JSON.stringify(modelStrs));
  assert.ok(modelStrs.includes(`${VLLM}/chat-default`), JSON.stringify(modelStrs));
});

test("[P2-4] buildChatFallbackPoolModelIds drops only ids cataloged as non-chat", () => {
  const build = (chatPoolFilter as Record<string, unknown>).buildChatFallbackPoolModelIds;
  assert.equal(typeof build, "function", "buildChatFallbackPoolModelIds must be exported");
  const pool = build as (...args: unknown[]) => string[];
  const synced = {
    a: [embedding("encoder-a"), chat("chat-a"), embedding("dual")],
    b: [chat("dual")],
    disabled: [embedding("orphan-b")],
  };
  const custom = [{ id: "custom-embed", supportedEndpoints: ["embeddings"] }, { id: "custom-x" }];
  const defaults = ["encoder-a", "custom-embed", "dual", "chat-default", "reg-1", "orphan-b"];
  assert.deepEqual(pool(VLLM, ["reg-1", "encoder-a"], defaults, synced, custom, ["a", "b"]), [
    "reg-1",
    "dual",
    "chat-default",
    "orphan-b",
  ]);
  assert.deepEqual(pool(VLLM, [], ["orphan-b", "x"], synced, []), ["x"]);
  const ollama = { host: [embedding("nomic-embed-text:latest"), embedding("bge-m3")] };
  assert.deepEqual(
    pool("ollama-local", [], ["nomic-embed-text", "bge-m3:latest", "gemma4"], ollama, []),
    ["gemma4"]
  );
  assert.deepEqual(pool("openai", ["gpt-image-1", "gpt-4o"], [], {}, []), ["gpt-4o"]);
});

// ── R9 [P2-2] namespaced ids stay distinct on synced endpoint routes ────────

test("[P2-2] ollama-local/team/encoder routes only to the host that synced team/encoder", async () => {
  const hostA = await createHost("ollama-local", "A", OLLAMA_LAN, [embedding("team/encoder")]);
  const hostB = await createHost("ollama-local", "B", "http://192.168.50.12:11434/v1", [
    embedding("encoder"),
  ]);
  const route = (model: string) =>
    syncedRouting.resolveLocalSyncedEndpointRoute(model, "embeddings");
  assert.deepEqual((await route("ollama-local/encoder"))?.connectionIds, [hostB]);
  for (const model of ["ollama-local/team/encoder", "ollama/team/encoder:latest"]) {
    const resolved = await route(model);
    assert.deepEqual(resolved?.connectionIds, [hostA], `${model}: ${JSON.stringify(resolved)}`);
  }
  const candidates = buildSelfHostedModelCandidates("ollama-local", "ollama/team/encoder");
  for (const id of ["team/encoder", "team/encoder:latest"]) assert.ok(candidates.has(id), id);
  for (const id of ["encoder", "encoder:latest"]) assert.ok(!candidates.has(id), id);
});

// ── R9 [P2-3] reverse-proxy path prefixes survive embeddings URL resolution ─

test("[P2-3] resolveSyncedEmbeddingsUrl keeps custom proxy prefixes, normalizes known suffixes", () => {
  const cases: Array<[string, string, string]> = [
    ["lm-studio", "http://localhost:1234/v1/chat/completions", "http://localhost:1234/v1"],
    [
      "lm-studio",
      "https://proxy.lan/lmstudio/v1/chat/completions",
      "https://proxy.lan/lmstudio/v1",
    ],
    ["ollama-local", "http://localhost:11434/api/chat", "http://localhost:11434/v1"],
    ["lemonade", "http://localhost:13305/api/v1", "http://localhost:13305/api/v1"],
    ["vllm", "http://localhost:8000", "http://localhost:8000/v1"],
    ["vllm", "https://host/openai/embeddings", "https://host/openai"],
    ["vllm", "https://host/openai", "https://host/openai"],
    ["ollama-local", "https://proxy.lan/custom-ollama", "https://proxy.lan/custom-ollama"],
  ];
  for (const [provider, baseUrl, root] of cases) {
    const url = syncedRouting.resolveSyncedEmbeddingsUrl(provider, baseUrl, undefined);
    assert.equal(url, `${root}/embeddings`, `${provider} ${baseUrl}`);
  }
});

// ── R9 [P2-4] auto/* connection allowlists keep only chat-serving hosts ─────

test("[P2-4] isConnectionEligibleForChatModel rejects a host that synced the id as non-chat", () => {
  const eligible = (chatPoolFilter as Record<string, unknown>).isConnectionEligibleForChatModel;
  assert.equal(typeof eligible, "function", "isConnectionEligibleForChatModel must be exported");
  const check = eligible as (params: Record<string, unknown>) => boolean;
  const base = { hasUserModels: true, customModels: [], registryModelIdSet: new Set<string>() };
  const ollama = { ...base, providerId: "ollama-local", modelId: "llama-local" };
  assert.equal(check({ ...ollama, connSynced: [chat("llama-local:latest")] }), true);
  assert.equal(check({ ...ollama, connSynced: [embedding("llama-local:latest")] }), false);
  const vllm = {
    ...base,
    providerId: VLLM,
    modelId: SHARED,
    customModels: [chat(SHARED)],
    defaultModel: SHARED,
    registryModelIdSet: new Set([SHARED]),
  };
  assert.equal(check({ ...vllm, connSynced: [] }), true, "custom chat model, unsynced host");
  for (const hasUserModels of [true, false]) {
    const params = { ...vllm, hasUserModels, connSynced: [embedding(SHARED)] };
    assert.equal(check(params), false, `hasUserModels=${hasUserModels}: own sync wins`);
  }
  const embedCustom = { ...vllm, customModels: [embedding(SHARED)], connSynced: [] };
  assert.equal(check(embedCustom), false, "a non-chat custom row never unlocks chat");
});
