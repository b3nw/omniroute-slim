/**
 * Surface-aware routing for self-hosted multi-host providers (ollama-local).
 *
 * Once `syncedAvailableModels` keeps `["embeddings"]` / `["images"]` models, every
 * read path must know which surface a request is for:
 * - credential selection (#11089 extended to embeddings/images, stale chat-only rows,
 *   cross-surface isolation, false all-rate-limited, session-affinity pins, overrides);
 * - chat pools (auto/* virtual combos, `provider/*` wildcards, bare-model inference);
 * - the dashboard model test runner and the Gemini-compatible `/v1beta/models` list.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-surface-routing-"));
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.APP_LOG_TO_FILE = "false";
process.env.REQUIRE_API_KEY = "false";
if (!process.env.API_KEY_SECRET) process.env.API_KEY_SECRET = "surface-routing-test-secret";

const core = await import("../../src/lib/db/core.ts");
const apiKeysDb = await import("../../src/lib/db/apiKeys.ts");
const providersDb = await import("../../src/lib/db/providers.ts");
const modelsDb = await import("../../src/lib/db/models.ts");
const settingsDb = await import("../../src/lib/db/settings.ts");
const auth = await import("../../src/sse/services/auth.ts");
const embeddingsRoute = await import("../../src/app/api/v1/embeddings/route.ts");
const embeddingService = await import("../../src/lib/embeddings/service.ts");
const virtualFactory = await import("../../open-sse/services/autoCombo/virtualFactory.ts");
const providerWildcard = await import("../../open-sse/services/combo/providerWildcard.ts");
const modelTestRunner = await import("../../src/lib/api/modelTestRunner.ts");
const v1betaModelsRoute = await import("../../src/app/api/v1beta/models/route.ts");

const PROVIDER = "ollama-local";
const EMBED = "embeddinggemma-2:latest";
const originalFetch = globalThis.fetch;

type SyncedEntry = { id: string; name?: string; apiFormat?: string; supportedEndpoints?: string[] };
type UpstreamCall = { url: string; authorization: string | null };

const chat = (id: string): SyncedEntry => ({ id, name: id, supportedEndpoints: ["chat"] });
const embedding = (id: string): SyncedEntry => ({
  id,
  name: id,
  apiFormat: "embeddings",
  supportedEndpoints: ["embeddings"],
});
const image = (id: string): SyncedEntry => ({
  id,
  name: id,
  apiFormat: "images-generations",
  supportedEndpoints: ["images"],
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

/** Mock every upstream host: embeddings answer 200, everything else a small chat reply. */
function installUpstreamMock(): UpstreamCall[] {
  const calls: UpstreamCall[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    calls.push({ url, authorization: new Headers(init?.headers).get("authorization") });
    if (url.endsWith("/embeddings")) {
      return Response.json({
        object: "list",
        data: [{ object: "embedding", embedding: [0.1, 0.2], index: 0 }],
        usage: { prompt_tokens: 1, total_tokens: 1 },
      });
    }
    return Response.json({
      id: "chatcmpl-test",
      object: "chat.completion",
      choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    });
  }) as typeof fetch;
  return calls;
}

type HostOptions = {
  priority?: number;
  port?: number;
  apiKey?: string;
  psd?: Record<string, unknown>;
  active?: boolean;
  testStatus?: string;
  baseUrl?: string;
  provider?: string;
};

async function createHost(
  name: string,
  models: SyncedEntry[] | null,
  options: HostOptions = {}
): Promise<string> {
  const provider = options.provider ?? PROVIDER;
  const created = (await providersDb.createProviderConnection({
    provider,
    authType: options.apiKey ? "apikey" : "none",
    ...(options.apiKey ? { apiKey: options.apiKey } : {}),
    name,
    isActive: options.active ?? true,
    testStatus: options.testStatus ?? "active",
    priority: options.priority ?? 1,
    providerSpecificData: {
      baseUrl: options.baseUrl ?? `http://127.0.0.1:${options.port ?? 18434}/v1`,
      ...options.psd,
    },
  })) as { id: string };
  if (models) {
    await modelsDb.replaceSyncedAvailableModelsForConnection(provider, created.id, models);
  }
  return created.id;
}

function selectedId(selected: unknown): string | null {
  if (!selected || typeof selected !== "object") return null;
  const id = (selected as { connectionId?: unknown }).connectionId;
  return typeof id === "string" ? id : null;
}

function select(model: string, options: Record<string, unknown> = {}, excluded?: string | null) {
  return auth.getProviderCredentials(PROVIDER, excluded ?? null, null, model, options);
}

const future = () => new Date(Date.now() + 10 * 60 * 1000).toISOString();

// ── credential selection ────────────────────────────────────────────────────

test("stale chat-only synced row fails open for embeddings when no sibling advertises the model", async () => {
  const hostId = await createHost("fe2187ca-style", [chat("gemma4:latest"), chat("qwen3:8b")]);
  const calls = installUpstreamMock();

  assert.equal(selectedId(await select(EMBED, { surface: "embeddings" })), hostId);

  const pinned = await embeddingService.createEmbeddingResponse(
    { model: `${PROVIDER}/${EMBED}`, input: "combo step" },
    { connectionId: hostId, isCombo: true, allowedConnections: [hostId] }
  );
  assert.equal(pinned.status, 200, await pinned.clone().text());

  const unrestricted = await embeddingsRoute.POST(
    new Request("http://localhost/v1/embeddings", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: `${PROVIDER}/${EMBED}`, input: "hello" }),
    }),
    {}
  );
  assert.equal(unrestricted.status, 200, await unrestricted.clone().text());
  const embeddingCalls = calls.filter((call) => call.url.endsWith("/embeddings"));
  assert.equal(embeddingCalls.length, 2);
  for (const call of embeddingCalls) {
    assert.equal(call.url, "http://127.0.0.1:18434/v1/embeddings", "must use the host's baseUrl");
    assert.equal(call.authorization, null);
  }
});

test("multi-host embeddings pin to the advertising host (#11089 extended to embeddings)", async () => {
  const hostA = await createHost("A", [chat("gemma4:latest"), embedding(EMBED)], { port: 18434 });
  const hostBModels = [chat("gemma4:latest"), embedding("nomic-embed-text:latest")];
  const hostB = await createHost("B", hostBModels, { priority: 2, port: 18435 });

  assert.equal(selectedId(await select(EMBED, { surface: "embeddings" })), hostA);
  assert.equal(
    selectedId(await select(EMBED, { surface: "embeddings" }, hostA)),
    null,
    "B never advertised the model and must not be selected when A is excluded"
  );
  assert.equal(
    selectedId(await select("nomic-embed-text:latest", { surface: "embeddings" }, hostA)),
    hostB
  );

  await providersDb.updateProviderConnection(hostA, { rateLimitedUntil: future() });
  const cooling = (await select(EMBED, { surface: "embeddings" })) as Record<string, unknown>;
  assert.notEqual(selectedId(cooling), hostB, "a cooling A must not fall over to B");
  assert.equal(cooling?.allRateLimited, true);
});

test("a stale chat-only host is rejected when a sibling explicitly advertises the embedding", async () => {
  const hostA = await createHost("A", [embedding(EMBED)], { port: 18434 });
  await createHost("stale B", [chat("gemma4:latest")], { priority: 2, port: 18435 });

  assert.equal(selectedId(await select(EMBED, { surface: "embeddings" })), hostA);
  assert.equal(selectedId(await select(EMBED, { surface: "embeddings" }, hostA)), null);
});

test("a disabled sibling's orphan embeddings row never blocks an active stale host", async () => {
  const hostA = await createHost("A", [embedding(EMBED)], { port: 18434 });
  const hostB = await createHost("stale B", [chat("gemma4:latest")], { priority: 2, port: 18435 });
  await providersDb.updateProviderConnection(hostA, { isActive: false });
  const calls = installUpstreamMock();

  assert.equal(selectedId(await select(EMBED, { surface: "embeddings" })), hostB);
  const response = await embeddingsRoute.POST(
    new Request("http://localhost/v1/embeddings", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: `${PROVIDER}/${EMBED}`, input: "hello" }),
    }),
    {}
  );
  assert.equal(response.status, 200, await response.clone().text());
  const urls = calls.filter((call) => call.url.endsWith("/embeddings")).map((call) => call.url);
  assert.deepEqual(urls, ["http://127.0.0.1:18435/v1/embeddings"]);

  // An active sibling still counts when excluded, outside the allowlist, or cooling.
  await providersDb.updateProviderConnection(hostA, { isActive: true });
  assert.equal(selectedId(await select(EMBED, { surface: "embeddings" }, hostA)), null);
  const allowlisted = await auth.getProviderCredentials(PROVIDER, null, [hostB], EMBED, {
    surface: "embeddings",
  });
  assert.notEqual(selectedId(allowlisted), hostB, "an allowlist must not unblock stale B");
  await providersDb.updateProviderConnection(hostA, { rateLimitedUntil: future() });
  assert.notEqual(selectedId(await select(EMBED, { surface: "embeddings" })), hostB);
});

test("[P2-3] only chat-only stale inventories fail open on a non-chat surface", async () => {
  const blocked: Array<[string, SyncedEntry[], "embeddings" | "images", string]> = [
    ["images-only", [image("flux")], "embeddings", EMBED],
    ["mixed chat+images", [chat("gemma4:latest"), image("flux")], "embeddings", EMBED],
    ["embeddings-only", [embedding("nomic-embed-text:latest")], "images", "flux-new"],
  ];
  for (const [label, models, surface, model] of blocked) {
    await resetStorage();
    await createHost(label, models);
    assert.equal(selectedId(await select(model, { surface })), null, label);
  }
  // Controls: a stale chat-only host and an unsynced host still fail open.
  for (const models of [[chat("gemma4:latest")], null]) {
    await resetStorage();
    const hostId = await createHost("control", models);
    const label = models ? "chat-only" : "unsynced";
    assert.equal(selectedId(await select(EMBED, { surface: "embeddings" })), hostId, label);
  }
});

test("cross-surface isolation: chat never selects an embeddings/images-only model", async () => {
  const hostId = await createHost("mixed", [
    chat("gemma4:latest"),
    embedding(EMBED),
    image("flux-image:latest"),
  ]);

  assert.equal(selectedId(await select(EMBED)), null, "default chat surface rejects embeddings");
  assert.equal(selectedId(await select(EMBED, { surface: "chat" })), null);
  assert.equal(selectedId(await select("flux-image:latest")), null);
  assert.equal(selectedId(await select("gemma4:latest")), hostId);
  assert.equal(selectedId(await select(EMBED, { surface: "embeddings" })), hostId);
  assert.equal(selectedId(await select("flux-image:latest", { surface: "images" })), hostId);
  assert.equal(selectedId(await select(EMBED, { surface: "images" })), null);
  assert.equal(selectedId(await select("gemma4:latest", { surface: "embeddings" })), null);
});

test("a host that synced only embeddings models is never a chat target", async () => {
  await createHost("embed-only", [embedding(EMBED), embedding("all-minilm:latest")]);
  assert.equal(selectedId(await select("gemma4:latest")), null);
  assert.equal(selectedId(await select(EMBED)), null);
});

test("untagged #11089 inventories stay compatible and :latest aliases match exactly", async () => {
  const legacyId = await createHost("legacy", [{ id: "gemma3:4b" }, { id: "qwen3" }]);
  assert.equal(selectedId(await select("gemma3:4b")), legacyId);
  assert.equal(selectedId(await select("gemma3:4b", { surface: "embeddings" })), legacyId);
  assert.equal(selectedId(await select("qwen3:latest")), legacyId, "bare id ↔ :latest alias");
  assert.equal(selectedId(await select("never-synced:1b")), null);

  await resetStorage();
  const taggedId = await createHost("tagged", [chat("gemma4:latest")]);
  assert.equal(selectedId(await select("gemma4")), taggedId, "gemma4 resolves gemma4:latest");
  assert.equal(selectedId(await select("ollama-local/gemma4:latest")), taggedId);
  assert.equal(selectedId(await select("gemma4:31b")), null, "never a wildcard/tag match");
});

test("[P2-2] team/encoder never selects a sibling host that synced a bare encoder", async () => {
  const hostA = await createHost("A", [embedding("team/encoder:latest")], { port: 18434 });
  await createHost("B", [embedding("encoder")], { priority: 2, port: 18435 });
  for (const model of ["team/encoder", "ollama-local/team/encoder", "ollama/team/encoder"]) {
    assert.equal(selectedId(await select(model, { surface: "embeddings" })), hostA, model);
    assert.equal(selectedId(await select(model, { surface: "embeddings" }, hostA)), null, model);
  }
});

test("non-advertising hosts with unrelated cooldowns never report allRateLimited", async () => {
  await createHost("A", [chat("gemma4:latest")], { port: 18434 });
  const hostB = await createHost("B", [chat("qwen3:8b")], { priority: 2, port: 18435 });
  await providersDb.updateProviderConnection(hostB, { rateLimitedUntil: future() });

  const result = await select("mystery-model:7b");
  assert.equal(result, null, `expected no account, got ${JSON.stringify(result)}`);
});

test("a session pinned to host A unpins to host B for a model only B advertises", async () => {
  await settingsDb.updateSettings({ sessionAffinityTtlMs: 60_000 });
  const hostA = await createHost("A", [chat("gemma4:latest")], { port: 18434 });
  const hostB = await createHost("B", [chat("qwen3:8b")], { priority: 2, port: 18435 });

  const first = await select("gemma4:latest", {
    sessionKey: "surface-s1",
    forcedConnectionId: hostA,
  });
  assert.equal(selectedId(first), hostA);

  const second = await select("qwen3:8b", { sessionKey: "surface-s1", forcedConnectionId: hostB });
  assert.equal(selectedId(second), hostB, "the stale pin to A must not override B");
});

test("operator overrides: surface-compatible custom models and allowedModels, excludedModels wins", async () => {
  const hostId = await createHost(
    "override",
    [chat("gemma4:latest"), embedding("nomic-embed-text:latest")],
    { psd: { allowedModels: ["gemma4:latest", "secret-model:*"] } }
  );
  assert.equal(selectedId(await select("secret-model:1b")), hostId, "allowedModels permits it");

  await resetStorage();
  const plainId = await createHost("plain", [
    chat("gemma4:latest"),
    embedding("nomic-embed-text:latest"),
  ]);
  await modelsDb.addCustomModel(
    PROVIDER,
    "private-embed:latest",
    "Private Embed",
    "manual",
    "embeddings",
    ["embeddings"]
  );
  assert.equal(
    selectedId(await select("private-embed:latest", { surface: "embeddings" })),
    plainId
  );
  assert.equal(
    selectedId(await select("private-embed:latest")),
    null,
    "an embeddings custom model must not unlock chat"
  );

  await resetStorage();
  await createHost("excluded", [chat("gemma4:latest")], {
    psd: { allowedModels: ["secret-model:*"], excludedModels: ["secret-model:1b"] },
  });
  assert.equal(selectedId(await select("secret-model:1b")), null, "excludedModels still wins");
});

/** Write the raw provider `customModels` row (bypasses addCustomModel defaults). */
function writeCustomModels(models: Array<Record<string, unknown>>) {
  core
    .getDbInstance()
    .prepare(
      "INSERT OR REPLACE INTO key_value (namespace, key, value) VALUES ('customModels', ?, ?)"
    )
    .run(PROVIDER, JSON.stringify(models));
}

/** Host A has qwen3:8b + EMBED; Host B has neither. Custom rows mirror A's catalog. */
async function seedHostAWithCustomCatalog(source: unknown) {
  const hostA = await createHost("A", [chat("gemma4:latest"), chat("qwen3:8b"), embedding(EMBED)], {
    port: 18434,
  });
  const hostBModels = [chat("gemma4:latest"), embedding("nomic-embed-text:latest")];
  const hostB = await createHost("B", hostBModels, { priority: 2, port: 18435 });
  writeCustomModels([
    { id: "qwen3:8b", name: "qwen3:8b", source, supportedEndpoints: ["chat"] },
    { id: EMBED, name: EMBED, source, apiFormat: "embeddings", supportedEndpoints: ["embeddings"] },
  ]);
  return { hostA, hostB };
}

test("imported custom models never bypass another host's synced inventory (#11089)", async () => {
  const importedSources = [
    "imported",
    "api-sync",
    "auto-sync",
    " IMPORTED ",
    "API-SYNC",
    "Auto-Sync",
  ];
  for (const source of importedSources) {
    await resetStorage();
    const { hostA, hostB } = await seedHostAWithCustomCatalog(source);
    const cases = [
      ["qwen3:8b", { surface: "chat" }],
      [EMBED, { surface: "embeddings" }],
    ] as const;
    for (const [model, options] of cases) {
      const label = `${source} ${options.surface} ${model}`;
      assert.equal(selectedId(await select(model, options)), hostA, `${label}: A advertises it`);
      assert.equal(selectedId(await select(model, options, hostA)), null, `${label}: B excluded`);
    }
    await providersDb.updateProviderConnection(hostA, { rateLimitedUntil: future() });
    for (const [model, options] of cases) {
      const cooling = (await select(model, options)) as Record<string, unknown>;
      assert.notEqual(
        selectedId(cooling),
        hostB,
        `${source} ${model}: cooling A must not fall to B`
      );
      assert.equal(cooling?.allRateLimited, true, `${source} ${model}`);
    }
  }
});

test("manual custom models still override across hosts, only on a compatible surface", async () => {
  for (const source of ["manual", undefined, "", "  "]) {
    await resetStorage();
    const { hostA, hostB } = await seedHostAWithCustomCatalog(source);
    const label = JSON.stringify(source ?? null);
    assert.equal(selectedId(await select("qwen3:8b", {}, hostA)), hostB, `${label}: chat`);
    assert.equal(
      selectedId(await select(EMBED, { surface: "embeddings" }, hostA)),
      hostB,
      `${label}: embeddings`
    );
    assert.equal(selectedId(await select(EMBED, {}, hostA)), null, `${label}: embed ≠ chat`);
    assert.equal(
      selectedId(await select("qwen3:8b", { surface: "embeddings" }, hostA)),
      null,
      `${label}: chat ≠ embeddings`
    );
  }
});

// ── read-side chat guards ───────────────────────────────────────────────────

async function seedMixedCatalog(): Promise<string> {
  const hostId = await createHost(
    "catalog",
    [chat("gemma4:latest"), embedding(EMBED), image("flux-image:latest")],
    { apiKey: "test-key" }
  );
  await modelsDb.addCustomModel(PROVIDER, "custom-embed", "Custom Embed", "manual", "embeddings", [
    "embeddings",
  ]);
  await modelsDb.addCustomModel(PROVIDER, "custom-chat", "Custom Chat");
  return hostId;
}

test("auto/* virtual combo pools exclude embeddings and images models", async () => {
  await seedMixedCatalog();
  const prepared = await virtualFactory.prepareVirtualAutoComboInputs();
  const modelStrs = [...prepared.regularCandidates, ...prepared.familyCandidates]
    .filter((candidate) => candidate.provider === PROVIDER)
    .map((candidate) => candidate.modelStr);

  assert.ok(modelStrs.includes(`${PROVIDER}/gemma4:latest`), JSON.stringify(modelStrs));
  assert.ok(modelStrs.includes(`${PROVIDER}/custom-chat`), JSON.stringify(modelStrs));
  for (const excluded of [EMBED, "flux-image:latest", "custom-embed"]) {
    assert.ok(!modelStrs.includes(`${PROVIDER}/${excluded}`), `${excluded} leaked into auto/*`);
  }
});

/** Distinct `allowedConnectionIds` of every prepared `vllm/shared-model` candidate. */
async function vllmSharedAllowlists(): Promise<string[]> {
  const prepared = await virtualFactory.prepareVirtualAutoComboInputs();
  const candidates = [...prepared.regularCandidates, ...prepared.familyCandidates];
  const shared = candidates.filter((candidate) => candidate.modelStr === "vllm/shared-model");
  return [...new Set(shared.map((candidate) => String(candidate.allowedConnectionIds)))];
}

test("[P2-4] auto/* scopes a chat model only to hosts that synced it for chat", async () => {
  const vllm = { provider: "vllm", port: 18601 };
  const hostA = await createHost("A", [chat("shared-model")], { ...vllm, apiKey: "sk-r9-a" });
  await createHost("B", [embedding("shared-model")], { ...vllm, apiKey: "sk-r9-b", priority: 2 });
  assert.deepEqual(await vllmSharedAllowlists(), [hostA], "embeddings-only B never serves chat");
  await providersDb.updateProviderConnection(hostA, { rateLimitedUntil: future() });
  assert.deepEqual(await vllmSharedAllowlists(), [], "a cooling A never falls over to B");
});

test("ollama-local/* wildcard expansion excludes embeddings and images models", async () => {
  await seedMixedCatalog();
  const expanded = await providerWildcard.expandProviderWildcardsInCombo({
    id: "combo-wildcard",
    name: "local-wildcard",
    models: [`${PROVIDER}/*`],
  });
  const models = (expanded.models as Array<{ model?: string }>).map((entry) => entry.model);
  assert.deepEqual(models, [`${PROVIDER}/gemma4:latest`]);
});

test("bare-model provider inference honors the requested surface", async () => {
  await createHost("inference", [
    chat("gemma4:latest"),
    embedding(EMBED),
    image("flux-image:latest"),
    { id: "legacy-chat:1b" },
  ]);

  assert.ok(!(await modelsDb.getActiveProvidersWithSyncedModel(EMBED)).includes(PROVIDER));
  assert.ok(
    !(await modelsDb.getActiveProvidersWithSyncedModel("flux-image:latest")).includes(PROVIDER)
  );
  assert.deepEqual(
    await modelsDb.getActiveProvidersWithSyncedModel(EMBED, { surface: "embeddings" }),
    [PROVIDER]
  );
  assert.deepEqual(
    await modelsDb.getActiveProvidersWithSyncedModel("flux-image:latest", { surface: "images" }),
    [PROVIDER]
  );
  assert.deepEqual(await modelsDb.getActiveProvidersWithSyncedModel("gemma4:latest"), [PROVIDER]);
  assert.deepEqual(await modelsDb.getActiveProvidersWithSyncedModel("legacy-chat:1b"), [PROVIDER]);
});

test("model test runner detects synced-only embedding and image models", async () => {
  const hostId = await createHost("test-runner", [
    chat("gemma4:latest"),
    embedding("nomic-embed-text:latest"),
    embedding("all-minilm:latest"),
    image("image-model"),
  ]);
  // An empty custom `[]` / `""` must not mask the synced embeddings endpoints.
  const emptyCustom = [{ id: "all-minilm:latest", supportedEndpoints: [], apiFormat: "" }];
  core
    .getDbInstance()
    .prepare(
      "INSERT OR REPLACE INTO key_value (namespace, key, value) VALUES ('customModels', ?, ?)"
    )
    .run(PROVIDER, JSON.stringify(emptyCustom));
  const calls = installUpstreamMock();

  for (const modelId of ["nomic-embed-text:latest", "all-minilm:latest"]) {
    calls.length = 0;
    const result = await modelTestRunner.runSingleModelTest({
      providerId: PROVIDER,
      modelId,
      connectionId: hostId,
      timeoutMs: 10_000,
    });
    const urls = calls.map((call) => call.url);
    assert.ok(urls.includes("http://127.0.0.1:18434/v1/embeddings"), `${modelId}: ${urls}`);
    assert.ok(!urls.some((url) => url.includes("/chat/completions")), `${modelId}: ${urls}`);
    assert.equal(result.status, "ok", `${modelId}: ${JSON.stringify(result)}`);
  }

  calls.length = 0;
  const imageResult = await modelTestRunner.runSingleModelTest({
    providerId: PROVIDER,
    modelId: "image-model",
    connectionId: hostId,
    timeoutMs: 10_000,
  });
  assert.equal(imageResult.skipped, true, JSON.stringify(imageResult));
  assert.equal(imageResult.httpStatus, 422);
  assert.equal(calls.length, 0, "an image model must never be dispatched as chat");
});

// ── R4 [P2-2] model test metadata stays scoped to the tested host ───────────

const SHARED = "shared-model:latest";
const HOST_A_CHAT_URL = "http://127.0.0.1:18434/v1/chat/completions";

/**
 * Create a host whose synced row sorts after `afterId`: the provider-wide union keeps
 * the last row per model id, so this sibling's metadata is the one that would shadow A.
 */
async function createHostAfter(
  afterId: string,
  name: string,
  models: SyncedEntry[],
  options: HostOptions
): Promise<string> {
  let id = await createHost(name, models, options);
  while (id < afterId) id = await createHost(name, models, options);
  return id;
}

function testShared(connectionId?: string) {
  return modelTestRunner.runSingleModelTest({
    providerId: PROVIDER,
    modelId: SHARED,
    ...(connectionId ? { connectionId } : {}),
    timeoutMs: 10_000,
  });
}

async function assertHostAChatTest(calls: UpstreamCall[], connectionId: string | undefined) {
  const label = connectionId ? `pinned ${connectionId}` : "unpinned";
  calls.length = 0;
  const result = await testShared(connectionId);
  const urls = calls.map((call) => call.url);
  assert.notEqual(result.skipped, true, `${label}: ${JSON.stringify(result)}`);
  assert.ok(!urls.some((url) => url.endsWith("/embeddings")), `${label}: ${urls}`);
  assert.ok(urls.includes(HOST_A_CHAT_URL), `${label}: ${urls}`);
  assert.equal(result.status, "ok", `${label}: ${JSON.stringify(result)}`);
}

test("[P2-2] a pinned model test reads only the tested host's synced metadata", async () => {
  const hostA = await createHost("A", [chat(SHARED)], { port: 18434 });
  const hostB = await createHostAfter(hostA, "B", [image(SHARED)], { port: 18435 });
  const hostC = await createHostAfter(hostA, "C", [embedding(SHARED)], { port: 18436 });
  const calls = installUpstreamMock();
  await assertHostAChatTest(calls, hostA);

  calls.length = 0;
  const imageResult = await testShared(hostB);
  assert.equal(imageResult.skipped, true, JSON.stringify(imageResult));
  assert.equal(imageResult.httpStatus, 422);
  assert.equal(calls.length, 0, "host B's own image metadata must skip the probe");

  calls.length = 0;
  const embedResult = await testShared(hostC);
  const urls = calls.map((call) => call.url);
  assert.ok(urls.includes("http://127.0.0.1:18436/v1/embeddings"), `${urls}`);
  assert.ok(!urls.some((url) => url.includes("/chat/completions")), `${urls}`);
  assert.equal(embedResult.status, "ok", JSON.stringify(embedResult));
});

test("[P2-2] a disabled host's synced metadata never shadows pinned or unpinned model tests", async () => {
  for (const shadow of [embedding(SHARED), image(SHARED)]) {
    await resetStorage();
    const hostA = await createHost("A", [chat(SHARED)], { port: 18434 });
    await createHostAfter(hostA, "disabled B", [shadow], { port: 18435, active: false });
    const calls = installUpstreamMock();
    await assertHostAChatTest(calls, hostA);
    await assertHostAChatTest(calls, undefined);
  }
});

test("[P2-2] an unsynced active host never inherits a disabled host's image metadata", async () => {
  const hostA = await createHost("unsynced A", null, { port: 18434 });
  await createHost("disabled B", [image(SHARED)], { port: 18435, active: false });
  const calls = installUpstreamMock();
  await assertHostAChatTest(calls, undefined);
  await assertHostAChatTest(calls, hostA);
});

// ── R6 [P1] an expired local host never falls back keyless to localhost ────

test("[P1] synced embeddings on an expired local host return 401 and never dispatch", async () => {
  const model = "all-minilm:latest";
  const hostId = await createHost("expired", [embedding(model)], {
    testStatus: "expired",
    baseUrl: "http://192.168.2.2:11434/v1",
  });
  const calls = installUpstreamMock();
  const scopes = [{ connectionId: hostId }, { allowedConnections: [hostId] }, {}];
  for (const scope of scopes) {
    const response = await embeddingService.createEmbeddingResponse(
      { model: `${PROVIDER}/${model}`, input: "hello" },
      scope
    );
    const text = await response.clone().text();
    const label = `${JSON.stringify(scope)}: ${text}`;
    assert.equal(response.status, 401, label);
    assert.match(text, /expired/i, label);
  }
  assert.deepEqual(
    calls.map((call) => call.url),
    [],
    "never dispatched (no keyless localhost:11434 fallback)"
  );
});

test("GET /v1beta/models lists only chat-selectable synced models as generateContent", async () => {
  await createHost("v1beta", [chat("gemma4:latest"), embedding(EMBED), image("flux-image:latest")]);
  const response = await v1betaModelsRoute.GET();
  assert.equal(response.status, 200);
  const body = (await response.json()) as {
    models: Array<{ name: string; supportedGenerationMethods: string[] }>;
  };
  const names = body.models.map((model) => model.name);
  assert.ok(names.includes(`models/${PROVIDER}/gemma4:latest`), JSON.stringify(names));
  for (const excluded of [EMBED, "flux-image:latest"]) {
    const entry = body.models.find((model) => model.name === `models/${PROVIDER}/${excluded}`);
    assert.ok(
      !entry?.supportedGenerationMethods.includes("generateContent"),
      `${excluded} must not be advertised for generateContent`
    );
  }
});

test("GET /v1beta/models skips non-chat custom models and untagged non-chat resurrections", async () => {
  await createHost("v1beta-custom", [
    chat("gemma4:latest"),
    embedding(EMBED),
    image("flux-image:latest"),
    embedding("dual-embed:latest"),
  ]);
  writeCustomModels([
    { id: "imp-embed", source: "imported", supportedEndpoints: ["embeddings"] },
    { id: "imp-image", source: "imported", supportedEndpoints: ["images"] },
    { id: "man-embed", source: "manual", supportedEndpoints: ["embeddings"] },
    { id: "man-image", source: "manual", supportedEndpoints: ["images"] },
    { id: EMBED, source: "imported" },
    { id: "flux-image:latest", source: "manual", supportedEndpoints: [] },
    { id: "custom-chat", source: "imported", supportedEndpoints: ["chat"] },
    { id: "legacy-chat:1b", source: "manual" },
    { id: "dual-embed:latest", source: "manual", supportedEndpoints: ["chat"] },
  ]);
  const response = await v1betaModelsRoute.GET();
  assert.equal(response.status, 200);
  const body = (await response.json()) as {
    models: Array<{ name: string; supportedGenerationMethods: string[] }>;
  };
  const generateContent = body.models
    .filter((model) => model.supportedGenerationMethods.includes("generateContent"))
    .map((model) => model.name);
  for (const id of ["gemma4:latest", "custom-chat", "legacy-chat:1b", "dual-embed:latest"]) {
    assert.ok(generateContent.includes(`models/${PROVIDER}/${id}`), `${id} must be advertised`);
  }
  for (const id of [
    "imp-embed",
    "imp-image",
    "man-embed",
    "man-image",
    EMBED,
    "flux-image:latest",
  ]) {
    assert.ok(!generateContent.includes(`models/${PROVIDER}/${id}`), `${id} leaked as chat`);
  }
});
