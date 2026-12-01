/**
 * Per-provider "hide newly discovered models by default" — Round 3 regressions
 * (src/lib/providerModels/defaultHiddenModels.ts).
 *
 * Covers alias-backed known models, a successful empty fetch-only sync, the
 * exact-match `defaultHidden` provenance (no slug-tail or cross-provider Codex
 * bleed), alias-key visibility reads plus the atomic imported POST, and the
 * post-fetch known-model baseline.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-default-hidden-r3-"));
process.env.DATA_DIR = TEST_DATA_DIR;
if (!process.env.API_KEY_SECRET) {
  process.env.API_KEY_SECRET = "test-default-hidden-r3-secret-" + Date.now();
}

const core = await import("../../src/lib/db/core.ts");
const { updateSettings } = await import("../../src/lib/db/settings.ts");
const modelsDb = await import("../../src/lib/db/models.ts");
const compatDb = await import("../../src/lib/db/models/compat.ts");
const providersDb = await import("../../src/lib/db/providers.ts");
const apiKeysDb = await import("../../src/lib/db/apiKeys.ts");
const defaultHidden = await import("../../src/lib/providerModels/defaultHiddenModels.ts");
const { persistDiscoveredModels } = await import("../../src/lib/providerModels/modelDiscovery.ts");
const { importManagedModels } = await import("../../src/lib/providerModels/managedModelImport.ts");
const syncModelsRoute = await import("../../src/app/api/providers/[id]/sync-models/route.ts");
const providerModelsRoute = await import("../../src/app/api/provider-models/route.ts");
const connectionModelsRoute = await import("../../src/app/api/providers/[id]/models/route.ts");
const scheduler = await import("../../src/shared/services/modelSyncScheduler.ts");
const v1ModelsCatalog = await import("../../src/app/api/v1/models/catalog.ts");

const originalFetch = globalThis.fetch;

async function resetStorage() {
  globalThis.fetch = originalFetch;
  syncModelsRoute.__resetLoopbackReadinessForTests();
  v1ModelsCatalog.__resetCatalogBuilderRunsForTest();
  core.resetDbInstance();
  apiKeysDb.resetApiKeyState();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  fs.mkdirSync(TEST_DATA_DIR, { recursive: true });
}

test.beforeEach(async () => {
  await resetStorage();
});

test.after(() => {
  globalThis.fetch = originalFetch;
  core.resetDbInstance();
  apiKeysDb.resetApiKeyState();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

async function enableFor(...providerIds: string[]) {
  await updateSettings({
    providerDefaultHiddenModels: Object.fromEntries(providerIds.map((id) => [id, true])),
  });
}

function seedSynced(providerId: string, connectionId: string, ids: string[]) {
  return modelsDb.replaceSyncedAvailableModelsForConnection(
    providerId,
    connectionId,
    ids.map((id) => ({ id, name: id, source: "imported" }))
  );
}

function toIds(models: unknown): string[] {
  return (models as Array<{ id: string }>).map((model) => model.id);
}

function compatEntry(providerId: string, modelId: string) {
  return modelsDb.getModelCompatOverrides(providerId).find((entry) => entry.id === modelId);
}

function isHidden(providerId: string, modelId: string) {
  return modelsDb.getModelIsHidden(providerId, modelId);
}

async function createConnection(provider: string, providerSpecificData = {}) {
  return (await providersDb.createProviderConnection({
    provider,
    authType: "apikey",
    name: `${provider}-${Math.random().toString(16).slice(2, 8)}`,
    apiKey: `sk-test-r3-${Math.random().toString(16).slice(2, 10)}`,
    isActive: true,
    testStatus: "active",
    providerSpecificData,
  })) as { id: string };
}

async function fetchCatalogIds(): Promise<string[]> {
  v1ModelsCatalog.__resetCatalogBuilderRunsForTest();
  const response = await v1ModelsCatalog.getUnifiedModelsResponse(
    new Request("http://localhost/api/v1/models")
  );
  assert.equal(response.status, 200);
  const body = (await response.json()) as { data: Array<{ id: string }> };
  return body.data.map((model) => model.id);
}

function syncModelsRequest(connectionId: string) {
  return syncModelsRoute.POST(
    new Request(`http://localhost/api/providers/${connectionId}/sync-models`, {
      method: "POST",
      headers: scheduler.buildModelSyncInternalHeaders(),
    }),
    { params: { id: connectionId } }
  );
}

/** Upstream stub; the loopback self-fetch fails so sync-models runs /models in-process. */
function stubUpstream(respond: () => Response | Promise<Response>) {
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.includes("__readiness_probe__")) return new Response(null, { status: 404 });
    if (url.includes("/api/providers/")) throw new TypeError("fetch failed");
    return respond();
  }) as typeof fetch;
}

function listUpstream(ids: string[]) {
  return Response.json({ object: "list", data: ids.map((id) => ({ id, object: "model" })) });
}

async function getProviderModelsPayload(provider: string) {
  const response = await providerModelsRoute.GET(
    new Request(`http://localhost/api/provider-models?provider=${provider}`)
  );
  assert.equal(response.status, 200);
  return (await response.json()) as ProviderModelsPayload;
}

type ProviderModelsPayload = {
  models: Array<{ id: string; isHidden?: boolean }>;
  modelCompatOverrides: Array<Record<string, unknown> & { id: string }>;
};

function patchProviderModel(provider: string, modelId: string, hidden: boolean) {
  const query = `provider=${provider}&modelId=${encodeURIComponent(modelId)}`;
  return providerModelsRoute.PATCH(
    new Request(`http://localhost/api/provider-models?${query}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ isHidden: hidden }),
    })
  );
}

function postImportedModel(provider: string, modelId: string) {
  return providerModelsRoute.POST(
    new Request("http://localhost/api/provider-models", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ provider, modelId, source: "imported" }),
    })
  );
}

// ── [P1] Alias-backed known models ───────────────────────────────────────────

test("[P1] a model already listed through an operator alias survives default-hidden sync", async () => {
  const connection = await createConnection("openrouter");
  await modelsDb.setModelAlias("alias-model", "openrouter/vendor/alias-backed-demo");
  const before = await fetchCatalogIds();
  assert.ok(
    before.includes("openrouter/vendor/alias-backed-demo"),
    "alias-backed model is listed before sync"
  );
  await enableFor("openrouter");

  stubUpstream(() => listUpstream(["vendor/alias-backed-demo", "vendor/alias-new-demo"]));
  const response = await syncModelsRequest(connection.id);
  assert.equal(response.status, 200, JSON.stringify(await response.clone().json()));

  assert.equal(isHidden("openrouter", "vendor/alias-backed-demo"), false, "alias-backed stays");
  assert.equal(isHidden("openrouter", "vendor/alias-new-demo"), true, "genuinely new is hidden");
  assert.equal(
    (await modelsDb.getModelAliases())["alias-model"],
    "openrouter/vendor/alias-backed-demo",
    "operator alias is not pruned"
  );
  const after = await fetchCatalogIds();
  assert.ok(after.includes("openrouter/vendor/alias-backed-demo"));
  assert.ok(!after.includes("openrouter/vendor/alias-new-demo"));
});

test("[P1] object-shaped and alias-key alias targets count as known for importManagedModels", async () => {
  await modelsDb.setModelAlias("alias-object", { model: "openrouter/vendor/alias-object-demo" });
  await modelsDb.setModelAlias("alias-kc", "kc/vendor/alias-kc-demo");
  await modelsDb.setModelAlias("alias-foreign", "groq/vendor/alias-foreign-demo");
  await enableFor("openrouter", "kilocode");

  const known = await defaultHidden.collectKnownModelIdsForProvider("openrouter");
  assert.ok(known.has("vendor/alias-object-demo"));
  assert.ok(!known.has("vendor/alias-foreign-demo"), "another provider's alias is not known");
  assert.ok(
    (await defaultHidden.collectKnownModelIdsForProvider("kilocode")).has("vendor/alias-kc-demo")
  );

  await importManagedModels({
    providerId: "openrouter",
    connectionId: "conn-alias",
    mode: "sync",
    fetchedModels: [{ id: "vendor/alias-object-demo" }, { id: "vendor/alias-foreign-demo" }],
  });
  assert.equal(isHidden("openrouter", "vendor/alias-object-demo"), false);
  assert.equal(isHidden("openrouter", "vendor/alias-foreign-demo"), true);
});

// ── [P2-A] Successful empty fetch-only sync ──────────────────────────────────

async function createCompatibleConnection(kind: "openai" | "anthropic") {
  const suffix = Math.random().toString(16).slice(2, 10);
  const provider =
    kind === "openai"
      ? `openai-compatible-chat-r3-${suffix}-0000-4000-8000-000000000000`
      : `anthropic-compatible-r3-${suffix}`;
  const endpoints = {
    baseUrl: "https://proxy.example.com",
    chatPath: kind === "openai" ? "/v1/chat/completions" : "/v1/messages",
    modelsPath: "/v1/models",
  };
  await providersDb.createProviderNode({
    id: provider,
    type: `${kind}-compatible`,
    name: `R3 ${kind} node`,
    prefix: `r3${kind}${suffix.slice(0, 4)}`,
    ...endpoints,
  });
  const connection = await createConnection(provider, endpoints);
  return { provider, connectionId: connection.id };
}

for (const kind of ["anthropic", "openai"] as const) {
  for (const enabled of [false, true]) {
    test(`[P2-A] ${kind}-compatible: HTTP 200 empty upstream clears the cache (default-hidden ${enabled ? "on" : "off"})`, async () => {
      const { provider, connectionId } = await createCompatibleConnection(kind);
      await seedSynced(provider, connectionId, ["old-model"]);
      if (enabled) await enableFor(provider);

      stubUpstream(() => Response.json({ data: [] }));
      const response = await syncModelsRequest(connectionId);
      assert.equal(response.status, 200, JSON.stringify(await response.clone().json()));
      assert.deepEqual(
        toIds(await modelsDb.getSyncedAvailableModelsForConnection(provider, connectionId)),
        [],
        "successful empty discovery clears the stale synced rows"
      );
      assert.deepEqual(modelsDb.getModelCompatOverrides(provider), []);
    });
  }

  test(`[P2-A] ${kind}-compatible: upstream failure still returns 502 and keeps the cache`, async () => {
    const { provider, connectionId } = await createCompatibleConnection(kind);
    await seedSynced(provider, connectionId, ["old-model"]);
    await enableFor(provider);

    stubUpstream(() => new Response("unavailable", { status: 503 }));
    assert.equal((await syncModelsRequest(connectionId)).status, 502);
    stubUpstream(() => {
      throw new TypeError("network down");
    });
    assert.equal((await syncModelsRequest(connectionId)).status, 502);
    assert.deepEqual(
      toIds(await modelsDb.getSyncedAvailableModelsForConnection(provider, connectionId)),
      ["old-model"]
    );
  });
}

// ── [P2-B] Default hides are exact-match only ────────────────────────────────

test("[P2-B] a default-hidden bare id never hides a known vendor-qualified sibling", async () => {
  const router = await createConnection("openrouter");
  await seedSynced("openrouter", router.id, ["vendor/r3-foo"]);
  await enableFor("openrouter");

  await persistDiscoveredModels("openrouter", router.id, [
    { id: "vendor/r3-foo" },
    { id: "r3-foo" },
  ]);

  assert.equal(isHidden("openrouter", "r3-foo"), true);
  assert.equal(compatEntry("openrouter", "r3-foo")?.defaultHidden, true, "provenance recorded");
  const ids = await fetchCatalogIds();
  assert.ok(ids.includes("openrouter/vendor/r3-foo"), "known qualified model stays listed");
  assert.ok(!ids.includes("openrouter/r3-foo"), "new bare model is hidden");
});

test("[P2-B] a default-hidden bare id never hides the built-in qwen/qwen3-embedding-8b", async () => {
  const router = await createConnection("openrouter");
  const builtIn = "openrouter/qwen/qwen3-embedding-8b";
  assert.ok((await fetchCatalogIds()).includes(builtIn), "built-in embedding listed pre-sync");
  await enableFor("openrouter");

  await persistDiscoveredModels("openrouter", router.id, [{ id: "qwen3-embedding-8b" }]);

  assert.equal(isHidden("openrouter", "qwen3-embedding-8b"), true);
  const ids = await fetchCatalogIds();
  assert.ok(ids.includes(builtIn), "built-in qualified embedding stays listed");
  assert.ok(!ids.includes("openrouter/qwen3-embedding-8b"));
});

test("[P2-B] an explicit kc unhide on a bare id survives a kilocode qualified default hide", async () => {
  const kilo = await createConnection("kilocode");
  await seedSynced("kilocode", kilo.id, ["r3-bare-demo"]);
  modelsDb.mergeModelCompatOverride("kc", "r3-bare-demo", { isHidden: false });
  await enableFor("kilocode");

  await persistDiscoveredModels("kilocode", kilo.id, [
    { id: "r3-bare-demo" },
    { id: "vendor/r3-bare-demo" },
  ]);

  assert.equal(isHidden("kilocode", "vendor/r3-bare-demo"), true);
  const ids = await fetchCatalogIds();
  assert.ok(
    ids.includes("kc/r3-bare-demo") || ids.includes("kilocode/r3-bare-demo"),
    `bare model stays listed — got ${JSON.stringify(ids.filter((id) => id.includes("r3-bare")))}`
  );
  assert.ok(!ids.some((id) => id.endsWith("/vendor/r3-bare-demo")), "qualified model hidden");
});

test("[P2-B] an operator eye toggle clears defaultHidden and restores slug bridging", async () => {
  const router = await createConnection("openrouter");
  await seedSynced("openrouter", router.id, ["r3-op-hidden", "other/r3-op-bare"]);
  await enableFor("openrouter");

  await persistDiscoveredModels("openrouter", router.id, [
    { id: "r3-op-hidden" },
    { id: "other/r3-op-bare" },
    { id: "vendor/r3-op-hidden" },
    { id: "r3-op-bare" },
  ]);
  assert.equal(compatEntry("openrouter", "vendor/r3-op-hidden")?.defaultHidden, true);
  assert.equal(compatEntry("openrouter", "r3-op-bare")?.defaultHidden, true);
  let ids = await fetchCatalogIds();
  assert.ok(ids.includes("openrouter/r3-op-hidden"), "default hide does not bridge to bare");
  assert.ok(ids.includes("openrouter/other/r3-op-bare"), "default bare hide does not bridge");

  modelsDb.setModelIsHidden("openrouter", "vendor/r3-op-hidden", true);
  assert.equal((await patchProviderModel("openrouter", "r3-op-bare", true)).status, 200);

  for (const modelId of ["vendor/r3-op-hidden", "r3-op-bare"]) {
    assert.deepEqual(compatEntry("openrouter", modelId), { id: modelId, isHidden: true });
  }
  ids = await fetchCatalogIds();
  assert.ok(!ids.includes("openrouter/r3-op-hidden"), "explicit qualified hide bridges to bare");
  assert.ok(!ids.includes("openrouter/other/r3-op-bare"), "explicit bare hide bridges to x/tail");
});

test("[P2-B] a default-hidden imported row keeps exact-match provenance across a re-sync", async () => {
  await enableFor("openrouter");
  const created = await postImportedModel("openrouter", "vendor/r3-imported");
  const { model } = (await created.json()) as { model: Record<string, unknown> };
  assert.equal(model.isHidden, true);
  assert.equal(model.defaultHidden, true);

  // The re-sync drops the imported row and preserves its compat flags.
  await importManagedModels({
    providerId: "openrouter",
    connectionId: "conn-r3",
    mode: "sync",
    fetchedModels: [{ id: "vendor/r3-imported" }],
  });
  assert.deepEqual(compatEntry("openrouter", "vendor/r3-imported"), {
    id: "vendor/r3-imported",
    isHidden: true,
    defaultHidden: true,
  });
});

// ── [P2-C] Cross-provider Codex-native isolation ─────────────────────────────

test("[P2-C] an OpenAI discovery default never suppresses Codex-native listings", async () => {
  const openai = await createConnection("openai");
  await createConnection("codex");
  const native = "gpt-5.5-xhigh";
  const codexIds = [native, `codex/${native}`, `cx/${native}`];
  const before = await fetchCatalogIds();
  for (const id of codexIds) assert.ok(before.includes(id), `${id} listed before discovery`);
  await enableFor("openai");

  await persistDiscoveredModels("openai", openai.id, [{ id: native }]);

  assert.equal(isHidden("openai", native), true);
  assert.equal(compatEntry("openai", native)?.defaultHidden, true);
  let ids = await fetchCatalogIds();
  assert.ok(!ids.includes(`openai/${native}`), "OpenAI listing is default-hidden");
  for (const id of codexIds) assert.ok(ids.includes(id), `${id} stays listed`);

  // Control (#11300): an explicit operator hide on the OpenAI page still applies.
  modelsDb.setModelIsHidden("openai", native, true);
  assert.equal(compatEntry("openai", native)?.defaultHidden, undefined);
  ids = await fetchCatalogIds();
  assert.ok(!ids.includes(native), "explicit OpenAI hide suppresses the bare Codex listing");
});

// ── [P2-D] Alias-key reads and the atomic imported POST ──────────────────────

test("[P2-D] kc connection excludeHidden honors a default hide stored under kilocode", async () => {
  const kc = await createConnection("kc");
  await seedSynced("kc", kc.id, ["vendor/r3-pool-known"]);
  await enableFor("kilocode");
  await persistDiscoveredModels("kc", kc.id, [
    { id: "vendor/r3-pool-known" },
    { id: "vendor/r3-pool-hidden" },
  ]);
  assert.equal(compatEntry("kilocode", "vendor/r3-pool-hidden")?.isHidden, true);

  stubUpstream(() => {
    throw new TypeError("offline");
  });
  const response = await connectionModelsRoute.GET(
    new Request(`http://localhost/api/providers/${kc.id}/models?excludeHidden=true`),
    { params: { id: kc.id } }
  );
  assert.equal(response.status, 200);
  const ids = toIds(((await response.json()) as { models: unknown[] }).models);
  assert.ok(ids.includes("vendor/r3-pool-known"), JSON.stringify(ids));
  assert.ok(!ids.includes("vendor/r3-pool-hidden"), "kilocode-stored hide applies to kc");
});

test("[P2-D] GET/PATCH /api/provider-models?provider=kc merge models and compat across keys", async () => {
  await createConnection("kc");
  await enableFor("kilocode");
  modelsDb.mergeModelCompatOverride("kc", "vendor/r3-pool-hidden", { normalizeToolCallId: true });
  await persistDiscoveredModels("kc", "conn-kc", [{ id: "vendor/r3-pool-hidden" }]);
  await modelsDb.addCustomModel("kilocode", "vendor/r3-canon-custom");
  await modelsDb.addCustomModel("kc", "vendor/r3-kc-custom");

  const assertMerged = (payload: ProviderModelsPayload, label: string) => {
    const entry = payload.modelCompatOverrides.find((e) => e.id === "vendor/r3-pool-hidden");
    assert.equal(entry?.isHidden, true, `${label}: kilocode hide visible on kc`);
    assert.equal(entry?.normalizeToolCallId, true, `${label}: kc compat field kept`);
    const modelIds = toIds(payload.models);
    assert.ok(modelIds.includes("vendor/r3-canon-custom"), `${label}: canonical custom row`);
    assert.ok(modelIds.includes("vendor/r3-kc-custom"), `${label}: alias custom row`);
    assert.equal(new Set(modelIds).size, modelIds.length, `${label}: no duplicates`);
  };
  assertMerged(await getProviderModelsPayload("kc"), "GET");

  const patched = await patchProviderModel("kc", "vendor/r3-kc-custom", true);
  assert.equal(patched.status, 200);
  assertMerged((await patched.json()) as ProviderModelsPayload, "PATCH");

  const all = await providerModelsRoute.GET(new Request("http://localhost/api/provider-models"));
  assert.deepEqual(((await all.json()) as ProviderModelsPayload).modelCompatOverrides, []);
});

test("[P2-D] imported POST never overwrites an unhide landing after its visibility read", async () => {
  await createConnection("kilocode");
  await enableFor("kilocode");
  const modelId = "vendor/r3-race";
  // The preceding /models discovery already default-hid the id under the canonical key.
  await persistDiscoveredModels("kc", "conn-kc", [{ id: modelId }]);
  assert.equal(compatEntry("kilocode", modelId)?.isHidden, true);

  type Statement = { get: (...args: unknown[]) => unknown };
  const db = core.getDbInstance() as unknown as { prepare: (sql: string) => Statement };
  const originalPrepare = db.prepare;
  const rawRow = (namespace: string, key: string) =>
    String(
      (
        originalPrepare
          .call(db, "SELECT value FROM key_value WHERE namespace = ? AND key = ?")
          .get(namespace, key) as { value?: string } | undefined
      )?.value ?? ""
    );
  // The concurrent operator PATCH { isHidden: false } (every storage key, like the route).
  const concurrentUnhide = () => {
    for (const key of ["kc", "kilocode"]) {
      void modelsDb.updateCustomModel(key, modelId, { isHidden: false });
      if (compatEntry(key, modelId))
        modelsDb.mergeModelCompatOverride(key, modelId, { isHidden: false });
    }
  };
  let fired = false;
  db.prepare = function (sql: string) {
    const statement = originalPrepare.call(this, sql);
    if (fired || !sql.includes("namespace = ? AND key = ?")) return statement;
    return {
      ...statement,
      get: (...args: unknown[]) => {
        const row = statement.get(...args) as { value?: string } | undefined;
        const readsHiddenCompat =
          args[0] === "modelCompatOverrides" && String(row?.value ?? "").includes(modelId);
        if (!fired && readsHiddenCompat && rawRow("customModels", "kc").includes(modelId)) {
          fired = true;
          queueMicrotask(concurrentUnhide);
        }
        return row;
      },
    };
  };
  try {
    assert.equal((await postImportedModel("kc", modelId)).status, 200);
  } finally {
    db.prepare = originalPrepare;
  }
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(fired, true, "the concurrent unhide interleaved with the POST");
  const row = ((await modelsDb.getCustomModels("kc")) as Array<Record<string, unknown>>).find(
    (model) => model.id === modelId
  );
  assert.equal(row?.isHidden, false, "the operator's later unhide wins on the custom row");
  assert.equal(isHidden("kilocode", modelId), false);
});

test("[P2-D] resolveAndApplyImportedCustomVisibilitySync keeps explicit flags and applies defaults", async () => {
  const resolve = compatDb.resolveAndApplyImportedCustomVisibilitySync;
  assert.equal(typeof resolve, "function");
  const args = (modelId: string) => ({
    provider: "kc",
    canonicalId: "kilocode",
    providerKeys: ["kilocode", "kc"],
    modelId,
    shouldApplyDefaultHidden: true,
  });

  // An explicit unhide (custom row) wins over a canonical default hide.
  await modelsDb.addCustomModel("kc", "vendor/r3-unhidden", undefined, "imported");
  await modelsDb.updateCustomModel("kc", "vendor/r3-unhidden", { isHidden: false });
  modelsDb.mergeModelCompatOverride("kilocode", "vendor/r3-unhidden", { isHidden: true });
  assert.notEqual(resolve(args("vendor/r3-unhidden")).isHidden, true);
  assert.equal(isHidden("kc", "vendor/r3-unhidden"), false);

  // A brand-new imported row is default-hidden on both the compat entry and the row.
  await modelsDb.addCustomModel("kc", "vendor/r3-fresh", undefined, "imported");
  const fresh = resolve(args("vendor/r3-fresh"));
  assert.equal(fresh.isHidden, true);
  assert.equal(fresh.defaultHidden, true);
  assert.equal(compatEntry("kilocode", "vendor/r3-fresh")?.defaultHidden, true);
  const freshRow = ((await modelsDb.getCustomModels("kc")) as Array<Record<string, unknown>>).find(
    (model) => model.id === "vendor/r3-fresh"
  );
  assert.equal(freshRow?.isHidden, true);
  assert.equal(freshRow?.defaultHidden, true);

  // A manual row is operator intent: never default-hidden.
  await modelsDb.addCustomModel("kc", "vendor/r3-manual");
  assert.notEqual(resolve(args("vendor/r3-manual")).isHidden, true);
  assert.equal(compatEntry("kilocode", "vendor/r3-manual"), undefined);
});

// ── [P2-E] Post-fetch known-model baseline ───────────────────────────────────

test("[P2-E] a manual add landing during the sync fetch is never retroactively hidden", async () => {
  const connection = await createConnection("openrouter");
  await enableFor("openrouter");
  let added = false;
  stubUpstream(async () => {
    if (!added) {
      added = true;
      await modelsDb.addCustomModel("openrouter", "r3-manual-inflight");
    }
    return listUpstream(["r3-manual-inflight", "r3-sync-brand-new"]);
  });

  const response = await syncModelsRequest(connection.id);
  assert.equal(response.status, 200, JSON.stringify(await response.clone().json()));
  assert.equal(added, true);
  assert.equal(isHidden("openrouter", "r3-manual-inflight"), false, "manual add stays visible");
  assert.equal(compatEntry("openrouter", "r3-manual-inflight"), undefined);
  assert.equal(isHidden("openrouter", "r3-sync-brand-new"), true);
  const ids = await fetchCatalogIds();
  assert.ok(ids.includes("openrouter/r3-manual-inflight"), "manual model stays listed");
  assert.ok(!ids.includes("openrouter/r3-sync-brand-new"));
});

test("[P2-E] the compat transaction treats any existing custom row as known", async () => {
  await modelsDb.addCustomModel("kc", "r3-manual-row");
  const hidden = compatDb.applyDefaultHiddenCompatOverridesSync({
    canonicalId: "kilocode",
    providerKeys: ["kilocode", "kc"],
    newIds: new Set(["r3-manual-row", "r3-tx-new"]),
  });
  assert.deepEqual([...hidden], ["r3-tx-new"]);
  assert.equal(compatEntry("kilocode", "r3-manual-row"), undefined);
  assert.deepEqual(compatEntry("kilocode", "r3-tx-new"), {
    id: "r3-tx-new",
    isHidden: true,
    defaultHidden: true,
  });
});
