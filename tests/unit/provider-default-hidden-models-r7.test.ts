/**
 * Per-provider "hide newly discovered models by default" — Round 7 closure
 * regression suite covering all 8 blocking Codex Round 6 findings.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-default-hidden-r7-"));
process.env.DATA_DIR = TEST_DATA_DIR;
if (!process.env.API_KEY_SECRET) {
  process.env.API_KEY_SECRET = "test-default-hidden-r7-secret-" + Date.now();
}

const core = await import("../../src/lib/db/core.ts");
const { updateSettings } = await import("../../src/lib/db/settings.ts");
const modelsDb = await import("../../src/lib/db/models.ts");
const compatDb = await import("../../src/lib/db/models/compat.ts");
const providersDb = await import("../../src/lib/db/providers.ts");
const apiKeysDb = await import("../../src/lib/db/apiKeys.ts");
const aliasResolver = await import("../../src/lib/modelAliasResolver.ts");
const { persistDiscoveredModels } = await import("../../src/lib/providerModels/modelDiscovery.ts");
const { importManagedModels } = await import("../../src/lib/providerModels/managedModelImport.ts");
const providerModelsRoute = await import("../../src/app/api/provider-models/route.ts");
const syncModelsRoute = await import("../../src/app/api/providers/[id]/sync-models/route.ts");
const connectionModelsRoute = await import("../../src/app/api/providers/[id]/models/route.ts");
const v1ModelsCatalog = await import("../../src/app/api/v1/models/catalog.ts");
const scheduler = await import("../../src/shared/services/modelSyncScheduler.ts");

const originalFetch = globalThis.fetch;

async function resetStorage() {
  globalThis.fetch = originalFetch;
  aliasResolver.invalidateAliasCache();
  syncModelsRoute.__resetLoopbackReadinessForTests();
  v1ModelsCatalog.__resetCatalogBuilderRunsForTest();
  core.resetDbInstance();
  apiKeysDb.resetApiKeyState();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  fs.mkdirSync(TEST_DATA_DIR, { recursive: true });
}

test.beforeEach(resetStorage);
test.after(() => {
  globalThis.fetch = originalFetch;
  aliasResolver.invalidateAliasCache();
  core.resetDbInstance();
  apiKeysDb.resetApiKeyState();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const toIds = (models: unknown) => (models as Array<{ id: string }>).map((m) => m.id);
const enableFor = (...ids: string[]) =>
  updateSettings({ providerDefaultHiddenModels: Object.fromEntries(ids.map((id) => [id, true])) });

const seedSynced = (providerId: string, connectionId: string, ids: string[]) =>
  modelsDb.replaceSyncedAvailableModelsForConnection(
    providerId,
    connectionId,
    ids.map((id) => ({ id, name: id, source: "imported" }))
  );

async function createConnection(provider: string, providerSpecificData = {}, extra = {}) {
  return (await providersDb.createProviderConnection({
    provider,
    authType: "apikey",
    name: `${provider}-${Math.random().toString(16).slice(2, 8)}`,
    apiKey: `sk-test-r7-${Math.random().toString(16).slice(2, 10)}`,
    isActive: true,
    testStatus: "active",
    providerSpecificData,
    ...extra,
  })) as { id: string };
}

function pmReq(method: string, body?: unknown, query = "") {
  return new Request(`http://localhost/api/provider-models${query ? `?${query}` : ""}`, {
    method,
    ...(body !== undefined
      ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }
      : {}),
  });
}

function stubUpstream(respond: (url: string) => Response | Promise<Response>) {
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.includes("__readiness_probe__")) return new Response(null, { status: 404 });
    if (url.includes("/api/providers/")) throw new TypeError("fetch failed");
    return respond(url);
  }) as typeof fetch;
}

async function fetchCatalogIds(): Promise<string[]> {
  v1ModelsCatalog.__resetCatalogBuilderRunsForTest();
  const res = await v1ModelsCatalog.getUnifiedModelsResponse(
    new Request("http://localhost/api/v1/models")
  );
  assert.equal(res.status, 200);
  return ((await res.json()) as { data: Array<{ id: string }> }).data.map((m) => m.id);
}

test("[R7.1 P1] vertex rejects unconsumable partner envelopes after empty v1beta/models", async () => {
  const vtx = await createConnection(
    "vertex",
    { region: "us-central1" },
    { authType: "oauth", accessToken: "ya29.vertex-r7-token" }
  );
  await seedSynced("vertex", vtx.id, ["gemini-cached"]);

  const cases: Array<[string, Record<string, unknown>]> = [
    ["publisherModels", { publisherModels: [{ name: "publishers/anthropic/models/claude-4-6" }] }],
    ["models with only id", { models: [{ id: "claude-sonnet-4-6" }] }],
  ];
  for (const [label, partnerPayload] of cases) {
    stubUpstream((url) => {
      if (url.includes("/v1beta/models")) return new Response(JSON.stringify({ models: [] }));
      if (url.includes("/publishers/anthropic/models")) {
        return new Response(JSON.stringify(partnerPayload));
      }
      return new Response("not found", { status: 404 });
    });

    const probe = await connectionModelsRoute.GET(
      new Request(`http://localhost/api/providers/${vtx.id}/models?refresh=true`, {
        headers: {
          ...scheduler.buildModelSyncInternalHeaders(),
          "x-omniroute-sync-fetch-only": "1",
        },
      }),
      { params: { id: vtx.id } }
    );
    const probeBody = (await probe.json()) as { source?: string; models?: unknown[] };
    assert.ok(
      !(
        probe.status === 200 &&
        probeBody.source === "api" &&
        (probeBody.models?.length ?? 0) === 0
      ),
      `${label} must not return authoritative empty api []: ${JSON.stringify(probeBody)}`
    );

    const syncRes = await syncModelsRoute.POST(
      new Request(`http://localhost/api/providers/${vtx.id}/sync-models`, {
        method: "POST",
        headers: scheduler.buildModelSyncInternalHeaders(),
      }),
      { params: { id: vtx.id } }
    );
    assert.equal(syncRes.status, 502, `${label} sync must fail closed with 502`);
    assert.deepEqual(
      toIds(await modelsDb.getSyncedAvailableModelsForConnection("vertex", vtx.id)),
      ["gemini-cached"]
    );
  }
});

test("[R7.2 P1] isModelAllowedForKey blocks kc/ model default-hidden under kilocode and allows after unhide", async () => {
  const conn = await createConnection("kc");
  await enableFor("kilocode");
  await persistDiscoveredModels("kc", conn.id, [{ id: "secret-model", name: "Secret" }]);

  const created = await apiKeysDb.createApiKey("r7-public-only", "machine-r7");
  await apiKeysDb.updateApiKeyPermissions(created.id, { disableNonPublicModels: true });

  assert.equal(await apiKeysDb.isModelAllowedForKey(created.key, "kc/secret-model"), false);
  assert.equal(await apiKeysDb.isModelAllowedForKey(created.key, "kilocode/secret-model"), false);

  const patchRes = await providerModelsRoute.PATCH(
    pmReq("PATCH", { isHidden: false }, "provider=kc&modelId=secret-model")
  );
  assert.equal(patchRes.status, 200);

  assert.equal(await apiKeysDb.isModelAllowedForKey(created.key, "kc/secret-model"), true);
  assert.equal(await apiKeysDb.isModelAllowedForKey(created.key, "kilocode/secret-model"), true);
});

test("[R7.3 P1] openrouter disk-cached catalog models stay visible on first sync while new models default-hide", async () => {
  const conn = await createConnection("openrouter");
  const cacheDir = path.join(TEST_DATA_DIR, "cache");
  fs.mkdirSync(cacheDir, { recursive: true });
  fs.writeFileSync(
    path.join(cacheDir, "openrouter-catalog.json"),
    JSON.stringify({
      fetchedAt: new Date().toISOString(),
      data: [{ id: "vendor/cached-live", name: "Cached Live" }],
    }),
    "utf8"
  );

  await enableFor("openrouter");
  await persistDiscoveredModels("openrouter", conn.id, [
    { id: "vendor/cached-live", name: "Cached Live" },
    { id: "vendor/truly-new", name: "Truly New" },
  ]);

  assert.equal(modelsDb.getModelIsHiddenAcrossKeys(["openrouter"], "vendor/cached-live"), false);
  assert.equal(modelsDb.getModelIsHiddenAcrossKeys(["openrouter"], "vendor/truly-new"), true);

  const catalogIds = await fetchCatalogIds();
  assert.ok(catalogIds.includes("openrouter/vendor/cached-live"));
  assert.ok(!catalogIds.includes("openrouter/vendor/truly-new"));
});

test("[R7.4 P2] visible mixed-case custom row prevents lowercase discovery defaultHidden conflict", async () => {
  const conn = await createConnection("openrouter");
  await modelsDb.addCustomModel("openrouter", "Vendor/Custom-Chat", "Custom Chat", "manual");
  modelsDb.setModelIsHidden("openrouter", "Vendor/Custom-Chat", false);
  await enableFor("openrouter");

  await importManagedModels({
    providerId: "openrouter",
    connectionId: conn.id,
    mode: "sync",
    fetchedModels: [
      { id: "vendor/custom-chat", name: "Custom Chat" },
      { id: "vendor/brand-new", name: "Brand New" },
    ],
  });

  const compat = modelsDb.getModelCompatOverrides("openrouter");
  assert.equal(
    compat.find((e) => e.id === "vendor/custom-chat"),
    undefined
  );
  assert.equal(compat.find((e) => e.id === "vendor/brand-new")?.defaultHidden, true);

  const aliases = await modelsDb.getModelAliases();
  assert.equal(aliases["custom-chat"], "openrouter/vendor/custom-chat");
  assert.equal(aliases["brand-new"], undefined);

  aliasResolver.invalidateAliasCache();
  assert.equal(
    await aliasResolver.resolveModelAliasWithSeedFallback("custom-chat"),
    "openrouter/vendor/custom-chat"
  );
  const catalogIds = await fetchCatalogIds();
  assert.ok(catalogIds.includes("openrouter/vendor/custom-chat"));
  assert.ok(!catalogIds.includes("openrouter/vendor/brand-new"));
});

test("[R7.5 P2] defaultHidden imported custom row does not hide mixed-case sibling", async () => {
  const conn = await createConnection("openrouter");
  await seedSynced("openrouter", conn.id, ["vendor/Model-X"]);
  await modelsDb.setModelAlias("upper-model-x", "openrouter/vendor/Model-X");
  await enableFor("openrouter");

  const postRes = await providerModelsRoute.POST(
    pmReq("POST", { provider: "openrouter", modelId: "vendor/model-x", source: "imported" })
  );
  assert.equal(postRes.status, 200);
  const posted = (await postRes.json()) as {
    model: { isHidden?: boolean; defaultHidden?: boolean };
  };
  assert.equal(posted.model.isHidden, true);
  assert.equal(posted.model.defaultHidden, true);

  const hiddenSet = modelsDb.getHiddenModelIdSetAcrossKeysSync(
    ["openrouter"],
    ["vendor/model-x", "vendor/Model-X"]
  );
  assert.equal(hiddenSet.has("vendor/model-x"), true);
  assert.equal(hiddenSet.has("vendor/Model-X"), false);

  aliasResolver.invalidateAliasCache();
  assert.equal(
    await aliasResolver.resolveModelAliasWithSeedFallback("upper-model-x"),
    "openrouter/vendor/Model-X"
  );
  const catalogIds = await fetchCatalogIds();
  assert.ok(catalogIds.includes("openrouter/vendor/Model-X"));
  assert.ok(!catalogIds.includes("openrouter/vendor/model-x"));
});

test("[R7.6 P2] transient empty sync preserves seen visibility and DELETE all=true clears seen history", async () => {
  const conn = await createConnection("openrouter");
  await persistDiscoveredModels("openrouter", conn.id, [{ id: "vendor/transient-visible" }]);

  await enableFor("openrouter");
  await persistDiscoveredModels("openrouter", conn.id, []);
  await persistDiscoveredModels("openrouter", conn.id, [
    { id: "vendor/transient-visible" },
    { id: "vendor/genuinely-new" },
  ]);

  assert.equal(
    modelsDb.getModelIsHiddenAcrossKeys(["openrouter"], "vendor/transient-visible"),
    false
  );
  assert.equal(modelsDb.getModelIsHiddenAcrossKeys(["openrouter"], "vendor/genuinely-new"), true);

  const delRes = await providerModelsRoute.DELETE(
    pmReq("DELETE", undefined, "provider=openrouter&all=true")
  );
  assert.equal(delRes.status, 200);

  await persistDiscoveredModels("openrouter", conn.id, [{ id: "vendor/transient-visible" }]);
  assert.equal(
    modelsDb.getModelIsHiddenAcrossKeys(["openrouter"], "vendor/transient-visible"),
    true
  );
});

test("[R7.7 P2] PUT clearing custom compat fields also clears stale modelCompatOverrides across keys", async () => {
  const modelId = "model-clear-test";
  assert.equal(
    (
      await providerModelsRoute.PUT(
        pmReq("PUT", {
          provider: "kilocode",
          modelId,
          upstreamHeaders: { "X-Tenant": "old" },
          preserveOpenAIDeveloperRole: true,
        })
      )
    ).status,
    200
  );
  assert.equal(
    (await providerModelsRoute.POST(pmReq("POST", { provider: "kc", modelId }))).status,
    200
  );
  assert.equal(
    (
      await providerModelsRoute.PUT(
        pmReq("PUT", {
          provider: "kc",
          modelId,
          upstreamHeaders: { "X-Tenant": "current" },
          preserveOpenAIDeveloperRole: false,
        })
      )
    ).status,
    200
  );
  assert.equal(
    (
      await providerModelsRoute.PUT(
        pmReq("PUT", {
          provider: "kc",
          modelId,
          upstreamHeaders: null,
          preserveOpenAIDeveloperRole: null,
        })
      )
    ).status,
    200
  );

  assert.deepEqual(modelsDb.getModelUpstreamExtraHeaders("kc", modelId), {});
  assert.deepEqual(modelsDb.getModelUpstreamExtraHeaders("kilocode", modelId), {});
  assert.equal(modelsDb.getModelPreserveOpenAIDeveloperRole("kc", modelId), undefined);
  assert.equal(modelsDb.getModelPreserveOpenAIDeveloperRole("kilocode", modelId), undefined);
});

test("[R7.8 P2] GET /api/providers/[id]/models?excludeHidden=true batches 1200 hidden checks in <=2 compat reads", async () => {
  const conn = await createConnection("kilocode");
  const hiddenIds = Array.from({ length: 1200 }, (_, i) => `vendor/hidden-${i}`);
  const visibleIds = ["vendor/visible-a", "vendor/visible-b"];
  await seedSynced("kilocode", conn.id, [...hiddenIds, ...visibleIds]);
  compatDb.applyDefaultHiddenCompatOverridesSync({
    canonicalId: "kilocode",
    providerKeys: ["kilocode", "kc"],
    newIds: new Set(hiddenIds),
  });

  const db = core.getDbInstance();
  let compatReads = 0;
  const origPrepare = db.prepare.bind(db);
  db.prepare = ((sql: string) => {
    const stmt = origPrepare(sql);
    if (sql.includes("key_value") && sql.includes("SELECT")) {
      const origGet = stmt.get.bind(stmt);
      stmt.get = (...args: unknown[]) => {
        if (args[0] === "modelCompatOverrides") compatReads++;
        return origGet(...args);
      };
    }
    return stmt;
  }) as typeof db.prepare;

  try {
    const res = await connectionModelsRoute.GET(
      new Request(`http://localhost/api/providers/${conn.id}/models?excludeHidden=true`),
      { params: { id: conn.id } }
    );
    assert.equal(res.status, 200);
    const returnedIds = toIds(((await res.json()) as { models: Array<{ id: string }> }).models);
    assert.ok(returnedIds.includes("vendor/visible-a") && returnedIds.includes("vendor/visible-b"));
    assert.equal(returnedIds.filter((id) => id.startsWith("vendor/hidden-")).length, 0);
    assert.ok(compatReads <= 2, `expected <= 2 modelCompatOverrides reads, got ${compatReads}`);
  } finally {
    db.prepare = origPrepare;
  }
});
