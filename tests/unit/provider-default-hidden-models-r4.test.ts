/**
 * Per-provider "hide newly discovered models by default" — Round 4 consolidation
 * regressions covering all 3 invariant classes:
 *  - Class 1A: Unified storage-key hidden-set resolution in auto-combo/combo pools
 *  - Class 1B: Full GET/PUT/DELETE/clear-all/resetOverride & synced-available-models parity
 *  - Class 2A: Legacy alias target shapes (array, { provider, model }, whitespace, foreign)
 *  - Class 2B: Late manual addCustomModel preservation during importManagedModels
 *  - Class 2C: Atomic transactional discovery persistence & Volcano Ark rollback
 *  - Class 3A: Empty authoritative sync managed-alias pruning (1-conn & 2-conn)
 *  - Class 3B: Malformed non-list HTTP 200 cache preservation across discovery branches
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-default-hidden-r4-"));
process.env.DATA_DIR = TEST_DATA_DIR;
if (!process.env.API_KEY_SECRET) {
  process.env.API_KEY_SECRET = "test-default-hidden-r4-secret-" + Date.now();
}

const core = await import("../../src/lib/db/core.ts");
const { updateSettings } = await import("../../src/lib/db/settings.ts");
const modelsDb = await import("../../src/lib/db/models.ts");
const contextOverridesDb = await import("../../src/lib/db/modelContextOverrides.ts");
const providersDb = await import("../../src/lib/db/providers.ts");
const apiKeysDb = await import("../../src/lib/db/apiKeys.ts");
const { persistDiscoveredModels } = await import("../../src/lib/providerModels/modelDiscovery.ts");
const { importManagedModels } = await import("../../src/lib/providerModels/managedModelImport.ts");
const syncModelsRoute = await import("../../src/app/api/providers/[id]/sync-models/route.ts");
const providerModelsRoute = await import("../../src/app/api/provider-models/route.ts");
const syncedModelsRoute = await import("../../src/app/api/synced-available-models/route.ts");
const connectionModelsRoute = await import("../../src/app/api/providers/[id]/models/route.ts");
const scheduler = await import("../../src/shared/services/modelSyncScheduler.ts");
const v1ModelsCatalog = await import("../../src/app/api/v1/models/catalog.ts");
const virtualFactory = await import("../../open-sse/services/autoCombo/virtualFactory.ts");
const comboVisibility = await import("../../open-sse/services/combo/comboVisibility.ts");
const undici = await import("undici");

const originalFetch = globalThis.fetch;
const originalDispatcher = undici.getGlobalDispatcher();

async function resetStorage() {
  globalThis.fetch = originalFetch;
  undici.setGlobalDispatcher(originalDispatcher);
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
  undici.setGlobalDispatcher(originalDispatcher);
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

async function createConnection(provider: string, providerSpecificData = {}) {
  return (await providersDb.createProviderConnection({
    provider,
    authType: "apikey",
    name: `${provider}-${Math.random().toString(16).slice(2, 8)}`,
    apiKey: `sk-test-r4-${Math.random().toString(16).slice(2, 10)}`,
    isActive: true,
    testStatus: "active",
    providerSpecificData,
  })) as { id: string };
}

async function createCompatibleConnection(kind: "openai" | "anthropic") {
  const suffix = Math.random().toString(16).slice(2, 10);
  const provider =
    kind === "openai"
      ? `openai-compatible-chat-r4-${suffix}-0000-4000-8000-000000000000`
      : `anthropic-compatible-r4-${suffix}`;
  const endpoints = {
    baseUrl: "https://proxy.example.com",
    chatPath: kind === "openai" ? "/v1/chat/completions" : "/v1/messages",
    modelsPath: "/v1/models",
  };
  await providersDb.createProviderNode({
    id: provider,
    type: `${kind}-compatible`,
    name: `R4 ${kind} node`,
    prefix: `r4${kind}${suffix.slice(0, 4)}`,
    ...endpoints,
  });
  const connection = await createConnection(provider, endpoints);
  return { provider, connectionId: connection.id };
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

function fetchConnectionModelsSyncOnly(connectionId: string) {
  return connectionModelsRoute.GET(
    new Request(`http://localhost/api/providers/${connectionId}/models?refresh=true`, {
      headers: {
        ...scheduler.buildModelSyncInternalHeaders(),
        "x-omniroute-sync-fetch-only": "1",
      },
    }),
    { params: { id: connectionId } }
  );
}

function stubUpstream(respond: (url: string, init?: RequestInit) => Response | Promise<Response>) {
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.includes("__readiness_probe__")) return new Response(null, { status: 404 });
    if (url.includes("/api/providers/")) throw new TypeError("fetch failed");
    return respond(url, init);
  }) as typeof fetch;
}

function listUpstream(ids: string[]) {
  return Response.json({ object: "list", data: ids.map((id) => ({ id, object: "model" })) });
}

function patchProviderModel(provider: string, modelId: string, hidden: boolean) {
  const query = `provider=${encodeURIComponent(provider)}&modelId=${encodeURIComponent(modelId)}`;
  return providerModelsRoute.PATCH(
    new Request(`http://localhost/api/provider-models?${query}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ isHidden: hidden }),
    })
  );
}

function putProviderModel(body: Record<string, unknown>) {
  return providerModelsRoute.PUT(
    new Request("http://localhost/api/provider-models", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    })
  );
}

function deleteProviderModel(query: string) {
  return providerModelsRoute.DELETE(
    new Request(`http://localhost/api/provider-models?${query}`, { method: "DELETE" })
  );
}

// ── Class 1A: virtualFactory + comboVisibility alias-key pools ───────────────

test("[Class 1A] prepareVirtualAutoComboInputs excludes default-hidden kc model stored under kilocode", async () => {
  const kc = await createConnection("kc");
  await seedSynced("kc", kc.id, ["vendor/visible-model"]);
  await enableFor("kilocode");

  await persistDiscoveredModels("kc", kc.id, [
    { id: "vendor/visible-model" },
    { id: "vendor/secret-model" },
  ]);
  assert.equal(compatEntry("kilocode", "vendor/secret-model")?.isHidden, true);
  assert.equal(compatEntry("kilocode", "vendor/secret-model")?.defaultHidden, true);

  const prepared = await virtualFactory.prepareVirtualAutoComboInputs({}, true);
  const kcModels = prepared.regularCandidates
    .filter((c) => c.provider === "kc" || c.provider === "kilocode")
    .map((c) => c.model);
  assert.ok(
    kcModels.includes("vendor/visible-model"),
    `visible model kept: ${JSON.stringify(kcModels)}`
  );
  assert.ok(
    !kcModels.includes("vendor/secret-model"),
    `default-hidden secret model excluded from auto pool: ${JSON.stringify(kcModels)}`
  );
  assert.equal(comboVisibility.isComboModelVisible("kc/vendor/secret-model"), false);

  // Control: un-hiding via PATCH makes secret-model enter regularCandidates
  const patched = await patchProviderModel("kilocode", "vendor/secret-model", false);
  assert.equal(patched.status, 200);
  const afterUnhide = await virtualFactory.prepareVirtualAutoComboInputs({}, true);
  const unhiddenModels = afterUnhide.regularCandidates
    .filter((c) => c.provider === "kc" || c.provider === "kilocode")
    .map((c) => c.model);
  assert.ok(unhiddenModels.includes("vendor/secret-model"), "unhidden model enters candidatePool");
  assert.equal(comboVisibility.isComboModelVisible("kc/vendor/secret-model"), true);
});

test("[Class 1A] explicit isHidden:false on kc beats defaultHidden:true on kilocode in auto pool and /v1/models", async () => {
  const kc = await createConnection("kc");
  await seedSynced("kc", kc.id, ["vendor/visible-model"]);
  await enableFor("kilocode");

  await persistDiscoveredModels("kc", kc.id, [
    { id: "vendor/visible-model" },
    { id: "vendor/secret-model" },
  ]);
  assert.equal(compatEntry("kilocode", "vendor/secret-model")?.defaultHidden, true);

  // Explicit unhide written only under alias key "kc", leaving kilocode defaultHidden intact.
  modelsDb.mergeModelCompatOverride("kc", "vendor/secret-model", { isHidden: false });

  const prepared = await virtualFactory.prepareVirtualAutoComboInputs({}, true);
  const kcModels = prepared.regularCandidates
    .filter((c) => c.provider === "kc" || c.provider === "kilocode")
    .map((c) => c.model);
  assert.ok(
    kcModels.includes("vendor/secret-model"),
    `explicit kc unhide must beat kilocode defaultHidden in candidatePool: ${JSON.stringify(kcModels)}`
  );

  const catalogIds = await fetchCatalogIds();
  assert.ok(
    catalogIds.some((id) => id.endsWith("/vendor/secret-model")),
    `explicit kc unhide must beat kilocode defaultHidden in /v1/models: ${JSON.stringify(
      catalogIds.filter((id) => id.includes("secret-model"))
    )}`
  );
  assert.equal(comboVisibility.isComboModelVisible("kc/vendor/secret-model"), true);
});

// ── Class 1B: PUT / DELETE / clear-all / resetOverride / synced parity ───────

test("[Class 1B] PUT, DELETE, compatOnly, and synced-available-models honor storage-key parity", async () => {
  const kc = await createConnection("kc");
  await modelsDb.addCustomModel("kc", "vendor/edit-me", "Edit Me", "manual");
  await seedSynced("kc", kc.id, ["vendor/synced-only"]);
  contextOverridesDb.setModelContextOverride("kc", "vendor/edit-me", 32768, "manual");

  // GET /api/synced-available-models?provider=kilocode returns synced row saved under "kc"
  const syncedRes = await syncedModelsRoute.GET(
    new Request("http://localhost/api/synced-available-models?provider=kilocode")
  );
  assert.equal(syncedRes.status, 200);
  const syncedBody = (await syncedRes.json()) as { models: Array<{ id: string }> };
  assert.ok(
    toIds(syncedBody.models).includes("vendor/synced-only"),
    `synced-available-models?provider=kilocode should see kc rows: ${JSON.stringify(syncedBody)}`
  );

  // PUT via canonical "kilocode" edits custom row stored under "kc" and normalizes context override
  const putRes = await putProviderModel({
    provider: "kilocode",
    modelId: "vendor/edit-me",
    modelName: "Updated Name",
    isFree: true,
    contextWindowOverride: 65536,
  });
  assert.equal(putRes.status, 200, JSON.stringify(await putRes.clone().json()));
  assert.equal(contextOverridesDb.getModelContextOverride("kilocode", "vendor/edit-me"), 65536);

  for (const key of ["kc", "kilocode"]) {
    const getRes = await providerModelsRoute.GET(
      new Request(`http://localhost/api/provider-models?provider=${key}`)
    );
    assert.equal(getRes.status, 200);
    const body = (await getRes.json()) as { models: Array<Record<string, unknown>> };
    const row = body.models.find((m) => m.id === "vendor/edit-me");
    assert.equal(row?.name, "Updated Name", `GET ?provider=${key} updated name`);
    assert.equal(row?.isFree, true, `GET ?provider=${key} updated isFree`);
    assert.equal(row?.contextWindowOverride, 65536, `GET ?provider=${key} contextWindowOverride`);
  }

  // PUT with contextWindowOverride: null clears overrides on BOTH "kc" and "kilocode"
  contextOverridesDb.setModelContextOverride("kc", "vendor/edit-me", 16384, "manual");
  const clearCtxRes = await putProviderModel({
    provider: "kilocode",
    modelId: "vendor/edit-me",
    contextWindowOverride: null,
  });
  assert.equal(clearCtxRes.status, 200);
  assert.equal(contextOverridesDb.getModelContextOverride("kilocode", "vendor/edit-me"), null);
  assert.equal(contextOverridesDb.getModelContextOverride("kc", "vendor/edit-me"), null);

  // PUT compatOnly with alias "kc" returns 200 (not 400 Unknown provider) and returns merged compat
  modelsDb.mergeModelCompatOverride("kilocode", "vendor/compat-only", { isHidden: true });
  const compatRes = await putProviderModel({
    provider: "kc",
    modelId: "vendor/compat-only",
    normalizeToolCallId: true,
  });
  assert.equal(compatRes.status, 200, JSON.stringify(await compatRes.clone().json()));
  const compatBody = (await compatRes.json()) as {
    modelCompatOverrides: Array<Record<string, unknown>>;
  };
  const mergedCompat = compatBody.modelCompatOverrides.find((e) => e.id === "vendor/compat-only");
  assert.equal(mergedCompat?.normalizeToolCallId, true);
  assert.equal(mergedCompat?.isHidden, true);

  // DELETE single model via canonical "kilocode" removes custom row stored under "kc"
  const delRes = await deleteProviderModel(
    `provider=kilocode&model=${encodeURIComponent("vendor/edit-me")}`
  );
  assert.equal(delRes.status, 200);
  assert.equal(((await delRes.json()) as { removed: boolean }).removed, true);
  assert.equal(toIds(await modelsDb.getCustomModels("kc")).includes("vendor/edit-me"), false);
  assert.equal(toIds(await modelsDb.getCustomModels("kilocode")).includes("vendor/edit-me"), false);
});

test("[Class 1B] DELETE resetOverride and all=true clear across alias/canonical keys and honor hidden state", async () => {
  const kc = await createConnection("kc");
  await seedSynced("kc", kc.id, ["vendor/reset-me"]);
  await modelsDb.addCustomModel("kc", "vendor/reset-me", "Custom Overlay", "manual");
  contextOverridesDb.setModelContextOverride("kc", "vendor/reset-me", 40000, "manual");
  contextOverridesDb.setModelContextOverride("kilocode", "vendor/reset-me", 50000, "manual");

  // Reset overlay via canonical "kilocode" clears "kc" custom row & both context overrides, keeps synced base
  const resetRes = await deleteProviderModel(
    `provider=kilocode&model=${encodeURIComponent("vendor/reset-me")}&resetOverride=true`
  );
  assert.equal(resetRes.status, 200);
  const resetBody = (await resetRes.json()) as { removed: boolean; resetOverride?: boolean };
  assert.equal(resetBody.removed, true);
  assert.equal(resetBody.resetOverride, true);
  assert.equal(toIds(await modelsDb.getCustomModels("kc")).includes("vendor/reset-me"), false);
  assert.equal(contextOverridesDb.getModelContextOverride("kc", "vendor/reset-me"), null);
  assert.equal(contextOverridesDb.getModelContextOverride("kilocode", "vendor/reset-me"), null);
  assert.ok(toIds(await modelsDb.getSyncedAvailableModels("kc")).includes("vendor/reset-me"));

  // OpenRouter resetOverride: visible restores managed alias; hidden under canonical "openrouter" suppresses it
  const orConn = await createConnection("openrouter");
  await seedSynced("openrouter", orConn.id, ["vendor/or-vis", "vendor/or-hid"]);
  await modelsDb.addCustomModel("openrouter", "vendor/or-vis", "OR Visible", "manual");
  await modelsDb.addCustomModel("openrouter", "vendor/or-hid", "OR Hidden", "manual");
  modelsDb.mergeModelCompatOverride("openrouter", "vendor/or-hid", { isHidden: true });

  const orVisRes = await deleteProviderModel(
    `provider=openrouter&model=${encodeURIComponent("vendor/or-vis")}&resetOverride=true`
  );
  assert.equal(orVisRes.status, 200);
  assert.equal(((await orVisRes.json()) as { removed: boolean }).removed, true);
  const aliasesAfterVis = await modelsDb.getModelAliases();
  assert.ok(
    Object.values(aliasesAfterVis).includes("openrouter/vendor/or-vis"),
    `visible resetOverride should restore OpenRouter alias: ${JSON.stringify(aliasesAfterVis)}`
  );

  const orHidRes = await deleteProviderModel(
    `provider=openrouter&model=${encodeURIComponent("vendor/or-hid")}&resetOverride=true`
  );
  assert.equal(orHidRes.status, 200);
  const aliasesAfterHid = await modelsDb.getModelAliases();
  assert.ok(
    !Object.values(aliasesAfterHid).includes("openrouter/vendor/or-hid"),
    `hidden canonical key must suppress alias on resetOverride: ${JSON.stringify(aliasesAfterHid)}`
  );

  // DELETE ?provider=kc&all=true clears rows under BOTH "kilocode" and "kc"
  await modelsDb.addCustomModel("kilocode", "vendor/canon-row", "Canon Row", "manual");
  await seedSynced("kilocode", kc.id, ["vendor/canon-synced"]);
  const clearRes = await deleteProviderModel("provider=kc&all=true");
  assert.equal(clearRes.status, 200);
  const clearBody = (await clearRes.json()) as {
    cleared: boolean;
    syncedAvailableModelListsRemoved: number;
  };
  assert.equal(clearBody.cleared, true);
  assert.ok(clearBody.syncedAvailableModelListsRemoved >= 2);
  assert.deepEqual(await modelsDb.getCustomModels("kilocode"), []);
  assert.deepEqual(await modelsDb.getCustomModels("kc"), []);
  assert.deepEqual(await modelsDb.getSyncedAvailableModels("kilocode"), []);
  assert.deepEqual(await modelsDb.getSyncedAvailableModels("kc"), []);

  // Verify UI hook sends providerId (canonical) in handleClearAllModels
  const hookSource = fs.readFileSync(
    path.resolve(
      "src/app/(dashboard)/dashboard/providers/[id]/hooks/useModelVisibilityHandlers.ts"
    ),
    "utf8"
  );
  const clearFnMatch = hookSource.match(/const handleClearAllModels[\s\S]*?const onTestModel/);
  assert.ok(clearFnMatch, "handleClearAllModels found");
  assert.ok(
    clearFnMatch[0].includes("encodeURIComponent(providerId)"),
    "handleClearAllModels must send providerId instead of providerStorageAlias"
  );
});

// ── Class 2A: aliasTargetModelId legacy shapes ───────────────────────────────

test("[Class 2A] array, { provider, model }, and whitespace-padded aliases stay visible; foreign provider is hidden", async () => {
  const conn = await createConnection("openrouter");
  await modelsDb.setModelAlias("a-array", ["openrouter/vendor/array-target"]);
  await modelsDb.setModelAlias("a-obj", { provider: "openrouter", model: "vendor/obj-target" });
  await modelsDb.setModelAlias("a-trim", "  openrouter/vendor/trim-target  ");
  await modelsDb.setModelAlias("a-foreign", {
    provider: "openai",
    model: "vendor/foreign-target",
  });
  await enableFor("openrouter");

  await persistDiscoveredModels("openrouter", conn.id, [
    { id: "vendor/array-target" },
    { id: "vendor/obj-target" },
    { id: "vendor/trim-target" },
    { id: "vendor/foreign-target" },
  ]);

  assert.equal(modelsDb.getModelIsHidden("openrouter", "vendor/array-target"), false);
  assert.equal(modelsDb.getModelIsHidden("openrouter", "vendor/obj-target"), false);
  assert.equal(modelsDb.getModelIsHidden("openrouter", "vendor/trim-target"), false);
  assert.equal(modelsDb.getModelIsHidden("openrouter", "vendor/foreign-target"), true);

  const catalogIds = await fetchCatalogIds();
  assert.ok(catalogIds.includes("openrouter/vendor/array-target"));
  assert.ok(catalogIds.includes("openrouter/vendor/obj-target"));
  assert.ok(catalogIds.includes("openrouter/vendor/trim-target"));
  assert.ok(!catalogIds.includes("openrouter/vendor/foreign-target"));
});

// ── Class 2B: importManagedModels late manual-add preservation ───────────────

test("[Class 2B] manual addCustomModel landing mid-import survives in customModels and is NOT default-hidden", async () => {
  const conn = await createConnection("openrouter");
  await modelsDb.addCustomModel("openrouter", "old-imported", "Old Imported", "imported");
  await enableFor("openrouter");

  type Statement = { get: (...args: unknown[]) => unknown };
  const db = core.getDbInstance() as unknown as { prepare: (sql: string) => Statement };
  const originalPrepare = db.prepare;
  let injected = false;
  db.prepare = function (sql: string) {
    const stmt = originalPrepare.call(this, sql);
    if (injected || !sql.includes("syncedAvailableModels") || !sql.includes("key = ?")) {
      return stmt;
    }
    return {
      ...stmt,
      get: (...args: unknown[]) => {
        const res = stmt.get(...args);
        if (!injected && args[0] === `openrouter:${conn.id}`) {
          injected = true;
          db.prepare = originalPrepare;
          // Fires AFTER importManagedModels reads previousModels & syncedAvailableModels,
          // BEFORE it prunes/updates customModels & writes synced + defaultHidden.
          void modelsDb.addCustomModel("openrouter", "late-manual-model", "Late Manual", "manual");
        }
        return res;
      },
    };
  };

  try {
    await importManagedModels({
      providerId: "openrouter",
      connectionId: conn.id,
      mode: "sync",
      fetchedModels: [{ id: "late-manual-model" }, { id: "brand-new-synced" }],
    });
  } finally {
    db.prepare = originalPrepare;
  }

  assert.equal(injected, true, "interleaved manual add fired");
  const customRows = (await modelsDb.getCustomModels("openrouter")) as Array<
    Record<string, unknown>
  >;
  const lateRow = customRows.find((r) => r.id === "late-manual-model");
  assert.ok(lateRow, `late manual row must survive in customModels: ${JSON.stringify(customRows)}`);
  assert.equal(lateRow.source, "manual");
  assert.equal(modelsDb.getModelIsHidden("openrouter", "late-manual-model"), false);
  assert.equal(modelsDb.getModelIsHidden("openrouter", "brand-new-synced"), true);

  const catalogIds = await fetchCatalogIds();
  assert.ok(catalogIds.includes("openrouter/late-manual-model"));
  assert.ok(!catalogIds.includes("openrouter/brand-new-synced"));
});

// ── Class 2C: Transactional persistDiscoveredModels & Volcano Ark rollback ───

function installCompatWriteFaultTrigger() {
  const db = core.getDbInstance();
  db.exec(`
    CREATE TEMP TRIGGER r4_fail_compat_insert
    BEFORE INSERT ON key_value
    WHEN NEW.namespace = 'modelCompatOverrides'
    BEGIN
      SELECT RAISE(ABORT, 'injected compat write failure');
    END;
    CREATE TEMP TRIGGER r4_fail_compat_update
    BEFORE UPDATE ON key_value
    WHEN NEW.namespace = 'modelCompatOverrides'
    BEGIN
      SELECT RAISE(ABORT, 'injected compat write failure');
    END;
  `);
}

function dropCompatWriteFaultTrigger() {
  const db = core.getDbInstance();
  db.exec(`
    DROP TRIGGER IF EXISTS r4_fail_compat_insert;
    DROP TRIGGER IF EXISTS r4_fail_compat_update;
  `);
}

test("[Class 2C] persistDiscoveredModels rolls back syncedAvailableModels when compat write fails", async () => {
  const conn = await createConnection("openrouter");
  await enableFor("openrouter");

  installCompatWriteFaultTrigger();
  try {
    await assert.rejects(
      () => persistDiscoveredModels("openrouter", conn.id, [{ id: "tx-atomic-model" }]),
      /injected compat write failure/
    );
  } finally {
    dropCompatWriteFaultTrigger();
  }

  // Must roll back syncedAvailableModels cleanly
  assert.deepEqual(
    toIds(await modelsDb.getSyncedAvailableModelsForConnection("openrouter", conn.id)),
    [],
    "syncedAvailableModels must roll back on compat write failure"
  );

  // Clean retry still treats tx-atomic-model as newly discovered and default-hides it
  await persistDiscoveredModels("openrouter", conn.id, [{ id: "tx-atomic-model" }]);
  assert.equal(modelsDb.getModelIsHidden("openrouter", "tx-atomic-model"), true);
  assert.equal(compatEntry("openrouter", "tx-atomic-model")?.defaultHidden, true);
});

test("[Class 2C] Volcano Ark direct sync-models rolls back syncedAvailableModels on compat write failure", async () => {
  const volc = await createConnection("volcengine-agent-plan", {
    volcConsoleCookie: "csrfToken=abc; AccountId=123",
    volcCsrfToken: "abc",
  });
  await enableFor("volcengine-agent-plan");

  const mockAgent = new undici.MockAgent();
  mockAgent.disableNetConnect();
  const consolePool = mockAgent.get("https://console.volcengine.com");
  consolePool
    .intercept({ path: (p: string) => p.includes("GetAgentPlanAFPUsage"), method: "POST" })
    .reply(200, { Result: {} })
    .persist();
  consolePool
    .intercept({ path: (p: string) => p.includes("ListAgentPlanLatestModel"), method: "POST" })
    .reply(200, {
      Result: {
        Data: [{ ModelId: "volc-tx-model", ModelName: "Volc TX Model" }],
      },
    })
    .persist();
  undici.setGlobalDispatcher(mockAgent);

  installCompatWriteFaultTrigger();
  let failedStatus = 0;
  try {
    const res = await syncModelsRequest(volc.id);
    failedStatus = res.status;
  } finally {
    dropCompatWriteFaultTrigger();
  }
  assert.equal(failedStatus, 500, "compat write failure aborts Volcano Ark sync-models");
  assert.deepEqual(
    toIds(await modelsDb.getSyncedAvailableModelsForConnection("volcengine-agent-plan", volc.id)),
    [],
    "Volcano Ark syncedAvailableModels must roll back on compat write failure"
  );

  // Retry succeeds and marks new plan model default-hidden
  const retryRes = await syncModelsRequest(volc.id);
  assert.equal(retryRes.status, 200, JSON.stringify(await retryRes.clone().json()));
  assert.equal(modelsDb.getModelIsHidden("volcengine-agent-plan", "volc-tx-model"), true);
  assert.equal(compatEntry("volcengine-agent-plan", "volc-tx-model")?.defaultHidden, true);
});

// ── Class 3A: Empty authoritative sync alias pruning ─────────────────────────

test("[Class 3A] empty authoritative sync prunes stale managed aliases for 1-conn and preserves sibling conn", async () => {
  const conn1 = await createConnection("openrouter");
  stubUpstream(() => listUpstream(["vendor/alpha", "vendor/beta"]));
  assert.equal((await syncModelsRequest(conn1.id)).status, 200);

  let aliases = await modelsDb.getModelAliases();
  assert.ok(Object.values(aliases).includes("openrouter/vendor/alpha"));
  assert.ok(Object.values(aliases).includes("openrouter/vendor/beta"));

  // Case A (single connection): upstream returns HTTP 200 { data: [] }
  stubUpstream(() => listUpstream([]));
  const emptyRes = await syncModelsRequest(conn1.id);
  assert.equal(emptyRes.status, 200, JSON.stringify(await emptyRes.clone().json()));
  assert.deepEqual(await modelsDb.getSyncedAvailableModels("openrouter"), []);
  aliases = await modelsDb.getModelAliases();
  assert.ok(
    !Object.values(aliases).includes("openrouter/vendor/alpha"),
    `alpha alias pruned: ${JSON.stringify(aliases)}`
  );
  assert.ok(
    !Object.values(aliases).includes("openrouter/vendor/beta"),
    `beta alias pruned: ${JSON.stringify(aliases)}`
  );
  const idsAfterEmpty = await fetchCatalogIds();
  assert.ok(!idsAfterEmpty.includes("openrouter/vendor/alpha"));
  assert.ok(!idsAfterEmpty.includes("openrouter/vendor/beta"));

  // Case B (two connections): Conn 1 has alpha, Conn 2 has beta; Conn 1 clears -> only alpha pruned
  const conn2 = await createConnection("openrouter");
  stubUpstream(() => listUpstream(["vendor/alpha"]));
  assert.equal((await syncModelsRequest(conn1.id)).status, 200);
  stubUpstream(() => listUpstream(["vendor/beta"]));
  assert.equal((await syncModelsRequest(conn2.id)).status, 200);

  stubUpstream(() => listUpstream([]));
  assert.equal((await syncModelsRequest(conn1.id)).status, 200);
  aliases = await modelsDb.getModelAliases();
  assert.ok(
    !Object.values(aliases).includes("openrouter/vendor/alpha"),
    "Conn 1 alpha alias pruned"
  );
  assert.ok(
    Object.values(aliases).includes("openrouter/vendor/beta"),
    "Conn 2 beta alias survives"
  );
  const idsTwoConn = await fetchCatalogIds();
  assert.ok(!idsTwoConn.includes("openrouter/vendor/alpha"));
  assert.ok(idsTwoConn.includes("openrouter/vendor/beta"));

  // Control: /models returning {} (no models array) leaves existing synced rows and aliases untouched
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.includes("__readiness_probe__")) return new Response(null, { status: 404 });
    return Response.json({});
  }) as typeof fetch;
  const noArrayRes = await syncModelsRequest(conn2.id);
  assert.equal(noArrayRes.status, 200);
  assert.deepEqual(toIds(await modelsDb.getSyncedAvailableModels("openrouter")), ["vendor/beta"]);
  assert.ok(Object.values(await modelsDb.getModelAliases()).includes("openrouter/vendor/beta"));
});

// ── Class 3B: Malformed non-list HTTP 200 cache preservation ─────────────────

for (const malformedPayload of [{ data: {} }, {}, { models: "bad" }] as const) {
  const label = JSON.stringify(malformedPayload);

  test(`[Class 3B] openai-compatible rejects malformed HTTP 200 ${label} (with and without cache)`, async () => {
    const { provider, connectionId } = await createCompatibleConnection("openai");

    // Without cache: /models sync-fetch-only returns 502 UPSTREAM_INVALID_RESPONSE
    stubUpstream(() => Response.json(malformedPayload));
    const noCacheModelsRes = await fetchConnectionModelsSyncOnly(connectionId);
    assert.equal(noCacheModelsRes.status, 502);
    assert.equal(
      ((await noCacheModelsRes.json()) as { code?: string }).code,
      "UPSTREAM_INVALID_RESPONSE"
    );

    // Seed cache + alias via valid sync
    stubUpstream(() => listUpstream(["keep-openai-model"]));
    assert.equal((await syncModelsRequest(connectionId)).status, 200);
    assert.ok(
      Object.values(await modelsDb.getModelAliases()).includes(`${provider}/keep-openai-model`)
    );

    // With cache: /models must NOT return { source: "api", models: [] }; sync-models returns 502 and preserves cache+aliases
    stubUpstream(() => Response.json(malformedPayload));
    const withCacheRes = await fetchConnectionModelsSyncOnly(connectionId);
    const withCacheBody = (await withCacheRes.json()) as { source?: string; models?: unknown[] };
    assert.ok(
      !(
        withCacheRes.status === 200 &&
        withCacheBody.source === "api" &&
        (withCacheBody.models?.length ?? 0) === 0
      ),
      `must not coerce malformed payload to api []: ${JSON.stringify(withCacheBody)}`
    );

    const syncRes = await syncModelsRequest(connectionId);
    assert.equal(syncRes.status, 502);
    assert.deepEqual(
      toIds(await modelsDb.getSyncedAvailableModelsForConnection(provider, connectionId)),
      ["keep-openai-model"]
    );
    assert.ok(
      Object.values(await modelsDb.getModelAliases()).includes(`${provider}/keep-openai-model`)
    );
  });

  test(`[Class 3B] anthropic-compatible rejects malformed HTTP 200 ${label} and preserves cache`, async () => {
    const { provider, connectionId } = await createCompatibleConnection("anthropic");
    stubUpstream(() => listUpstream(["keep-anthropic-model"]));
    assert.equal((await syncModelsRequest(connectionId)).status, 200);

    stubUpstream(() => Response.json(malformedPayload));
    const modelsRes = await fetchConnectionModelsSyncOnly(connectionId);
    const modelsBody = (await modelsRes.json()) as { source?: string; models?: unknown[] };
    assert.ok(
      !(
        modelsRes.status === 200 &&
        modelsBody.source === "api" &&
        (modelsBody.models?.length ?? 0) === 0
      ),
      `must not coerce malformed payload to api []: ${JSON.stringify(modelsBody)}`
    );

    const syncRes = await syncModelsRequest(connectionId);
    assert.equal(syncRes.status, 502);
    assert.deepEqual(
      toIds(await modelsDb.getSyncedAvailableModelsForConnection(provider, connectionId)),
      ["keep-anthropic-model"]
    );
    assert.ok(
      Object.values(await modelsDb.getModelAliases()).includes(`${provider}/keep-anthropic-model`)
    );
  });
}

for (const provider of ["openrouter", "groq", "huggingface"] as const) {
  for (const malformedPayload of [{ data: {} }, {}] as const) {
    test(`[Class 3B] ${provider} rejects malformed HTTP 200 ${JSON.stringify(malformedPayload)} and preserves cache`, async () => {
      const conn = await createConnection(provider);
      stubUpstream(() => listUpstream([`keep-${provider}-model`]));
      assert.equal((await syncModelsRequest(conn.id)).status, 200);
      assert.deepEqual(
        toIds(await modelsDb.getSyncedAvailableModelsForConnection(provider, conn.id)),
        [`keep-${provider}-model`]
      );

      stubUpstream(() => Response.json(malformedPayload));
      const modelsRes = await fetchConnectionModelsSyncOnly(conn.id);
      const modelsBody = (await modelsRes.json()) as { source?: string; models?: unknown[] };
      assert.ok(
        !(
          modelsRes.status === 200 &&
          modelsBody.source === "api" &&
          (modelsBody.models?.length ?? 0) === 0
        ),
        `${provider} must not coerce malformed payload to api []: ${JSON.stringify(modelsBody)}`
      );

      const syncRes = await syncModelsRequest(conn.id);
      assert.equal(syncRes.status, 502);
      assert.deepEqual(
        toIds(await modelsDb.getSyncedAvailableModelsForConnection(provider, conn.id)),
        [`keep-${provider}-model`]
      );
      if (provider === "openrouter") {
        assert.ok(
          Object.values(await modelsDb.getModelAliases()).includes(
            `openrouter/keep-${provider}-model`
          )
        );
      }
    });
  }
}

test("[Class 3B] HTTP 200 non-JSON HTML body returns 502 UPSTREAM_INVALID_RESPONSE and preserves cache on openai-compatible and openrouter", async () => {
  const htmlResponse = () =>
    new Response("<html>error</html>", {
      status: 200,
      headers: { "content-type": "text/html" },
    });

  // 1. openai-compatible: uncached -> 502 UPSTREAM_INVALID_RESPONSE; cached -> cache preserved + sync-models 502
  const { provider: compatProvider, connectionId: compatConnId } =
    await createCompatibleConnection("openai");
  stubUpstream(htmlResponse);
  const compatUncachedRes = await fetchConnectionModelsSyncOnly(compatConnId);
  assert.equal(compatUncachedRes.status, 502);
  assert.equal(
    ((await compatUncachedRes.json()) as { code?: string }).code,
    "UPSTREAM_INVALID_RESPONSE"
  );

  stubUpstream(() => listUpstream(["keep-html-compat"]));
  assert.equal((await syncModelsRequest(compatConnId)).status, 200);
  stubUpstream(htmlResponse);
  const compatCachedSyncRes = await syncModelsRequest(compatConnId);
  assert.equal(compatCachedSyncRes.status, 502);
  assert.deepEqual(
    toIds(await modelsDb.getSyncedAvailableModelsForConnection(compatProvider, compatConnId)),
    ["keep-html-compat"]
  );
  assert.ok(
    Object.values(await modelsDb.getModelAliases()).includes(`${compatProvider}/keep-html-compat`)
  );

  // 2. openrouter (configured PROVIDER_MODELS_CONFIG branch): uncached -> degraded local_catalog (never api []) + sync-models 502; cached -> cache preserved + sync-models 502
  const orConn = await createConnection("openrouter");
  stubUpstream(htmlResponse);
  const orUncachedRes = await fetchConnectionModelsSyncOnly(orConn.id);
  const orUncachedBody = (await orUncachedRes.json()) as {
    source?: string;
    models?: unknown[];
    code?: string;
  };
  assert.ok(
    orUncachedRes.status === 502
      ? orUncachedBody.code === "UPSTREAM_INVALID_RESPONSE"
      : orUncachedBody.source === "local_catalog",
    `openrouter HTML 200 must degrade to local_catalog or 502 UPSTREAM_INVALID_RESPONSE, got ${orUncachedRes.status} ${JSON.stringify(orUncachedBody)}`
  );
  assert.equal((await syncModelsRequest(orConn.id)).status, 502);

  stubUpstream(() => listUpstream(["keep-html-openrouter"]));
  assert.equal((await syncModelsRequest(orConn.id)).status, 200);
  stubUpstream(htmlResponse);
  const orCachedSyncRes = await syncModelsRequest(orConn.id);
  assert.equal(orCachedSyncRes.status, 502);
  assert.deepEqual(
    toIds(await modelsDb.getSyncedAvailableModelsForConnection("openrouter", orConn.id)),
    ["keep-html-openrouter"]
  );
  assert.ok(
    Object.values(await modelsDb.getModelAliases()).includes("openrouter/keep-html-openrouter")
  );
});
