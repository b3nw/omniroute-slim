/**
 * Round 8 final closure regression suite (5 blocking Codex R7 P2s + 1 P3 note).
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { makeManagementSessionRequest } from "../helpers/managementSession.ts";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-default-hidden-r8-"));
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.API_KEY_SECRET ||= "test-default-hidden-r8-secret-" + Date.now();

const core = await import("../../src/lib/db/core.ts");
const { updateSettings } = await import("../../src/lib/db/settings.ts");
const modelsDb = await import("../../src/lib/db/models.ts");
const compatDb = await import("../../src/lib/db/models/compat.ts");
const providersDb = await import("../../src/lib/db/providers.ts");
const aliasResolver = await import("../../src/lib/modelAliasResolver.ts");
const { applyDefaultHiddenToNewDiscoveredModels } =
  await import("../../src/lib/providerModels/defaultHiddenModels.ts");
const { persistDiscoveredModels } = await import("../../src/lib/providerModels/modelDiscovery.ts");
const { importManagedModels } = await import("../../src/lib/providerModels/managedModelImport.ts");
const { getComboBuilderOptions } = await import("../../src/lib/combos/builderOptions.ts");
const pmRoute = await import("../../src/app/api/provider-models/route.ts");
const testAllRoute = await import("../../src/app/api/models/test-all/route.ts");
const v1Catalog = await import("../../src/app/api/v1/models/catalog.ts");
const virtualFactory = await import("../../open-sse/services/autoCombo/virtualFactory.ts");
const { isHiddenModelMatch, resolveProviderHiddenSet } =
  await import("../../src/shared/utils/hiddenModelMatch.ts");

const originalFetch = globalThis.fetch;

function cleanup() {
  globalThis.fetch = originalFetch;
  aliasResolver.invalidateAliasCache();
  v1Catalog.__resetCatalogBuilderRunsForTest();
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

test.beforeEach(() => {
  cleanup();
  fs.mkdirSync(TEST_DATA_DIR, { recursive: true });
});
test.after(cleanup);

const enableFor = (...ids: string[]) =>
  updateSettings({ providerDefaultHiddenModels: Object.fromEntries(ids.map((id) => [id, true])) });

const seedSynced = (providerId: string, connId: string, ids: string[]) =>
  modelsDb.replaceSyncedAvailableModelsForConnection(
    providerId,
    connId,
    ids.map((id) => ({ id, name: id, source: "imported" }))
  );

const createConn = async (provider: string) =>
  (await providersDb.createProviderConnection({
    provider,
    authType: "apikey",
    name: `${provider}-${Math.random().toString(16).slice(2, 8)}`,
    apiKey: `sk-r8-${Math.random().toString(16).slice(2, 10)}`,
    isActive: true,
    testStatus: "active",
    providerSpecificData: {},
  })) as { id: string };

const pmReq = (method: string, body?: unknown, query = "") =>
  new Request(`http://localhost/api/provider-models${query ? `?${query}` : ""}`, {
    method,
    ...(body !== undefined
      ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }
      : {}),
  });

async function fetchCatalogIds(): Promise<string[]> {
  v1Catalog.__resetCatalogBuilderRunsForTest();
  const res = await v1Catalog.getUnifiedModelsResponse(
    new Request("http://localhost/api/v1/models")
  );
  assert.equal(res.status, 200);
  return ((await res.json()) as { data: Array<{ id: string }> }).data.map((m) => m.id);
}

test("[R8.1 P2] test-all autoHideFailed on kilocode overrides prior kc unhide", async () => {
  const conn = await createConn("kilocode");
  await seedSynced("kilocode", conn.id, ["vendor/flaky-model", "vendor/healthy-model"]);
  assert.equal(
    (
      await pmRoute.PATCH(
        pmReq("PATCH", { isHidden: false }, "provider=kc&modelId=vendor%2Fflaky-model")
      )
    ).status,
    200
  );

  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ error: { message: "model not found" } }), {
      status: 404,
      headers: { "content-type": "application/json" },
    })) as typeof fetch;

  const testRes = await testAllRoute.POST(
    await makeManagementSessionRequest("http://localhost/api/models/test-all", {
      method: "POST",
      body: {
        providerId: "kilocode",
        modelIds: ["vendor/flaky-model"],
        connectionId: conn.id,
        respectRateLimit: false,
        autoHideFailed: true,
      },
    })
  );
  assert.equal(testRes.status, 200);
  const body = (await testRes.json()) as { results: Record<string, { hidden?: boolean }> };
  assert.equal(body.results["vendor/flaky-model"]?.hidden, true);

  const hiddenMap = modelsDb.getHiddenModelsByProvider();
  for (const key of ["kilocode", "kc"]) {
    assert.equal(
      isHiddenModelMatch(resolveProviderHiddenSet(hiddenMap, key), "vendor/flaky-model"),
      true
    );
  }
  const catalogIds = await fetchCatalogIds();
  assert.ok(
    !catalogIds.includes("kilocode/vendor/flaky-model") &&
      !catalogIds.includes("kc/vendor/flaky-model")
  );

  const prepared = await virtualFactory.prepareVirtualAutoComboInputs({}, true);
  assert.ok(
    !prepared.regularCandidates.some(
      (c) => (c.provider === "kilocode" || c.provider === "kc") && c.model === "vendor/flaky-model"
    )
  );
});

test("[R8.2 P2] managedModelImport rechecks live visibility inside alias TX", async () => {
  const providerId = "openai-compatible-r8race";
  await providersDb.createProviderNode({
    id: providerId,
    type: "openai-compatible",
    name: "R8 Race Node",
    prefix: "r8race",
    apiType: "chat",
    baseUrl: "https://race.example.test/v1",
  });
  const conn = await createConn(providerId);
  await modelsDb.setModelAlias("race-model", `${providerId}/race-model`);

  const db = core.getDbInstance();
  const origPrepare = db.prepare.bind(db);
  let injectedHide = false;
  (db as unknown as { prepare: typeof db.prepare }).prepare = ((sql: string) => {
    const stmt = origPrepare(sql);
    if (!injectedHide && sql.includes("FROM provider_nodes WHERE id = ?")) {
      return {
        ...stmt,
        get: (...args: unknown[]) => {
          const row = stmt.get(...args);
          if (!injectedHide && args[0] === providerId) {
            injectedHide = true;
            modelsDb.mergeModelCompatOverride(providerId, "race-model", { isHidden: true });
          }
          return row;
        },
      };
    }
    return stmt;
  }) as typeof db.prepare;

  try {
    await importManagedModels({
      providerId,
      connectionId: conn.id,
      mode: "sync",
      fetchedModels: [{ id: "race-model", name: "race-model" }],
    });
  } finally {
    (db as unknown as { prepare: typeof db.prepare }).prepare = origPrepare;
  }

  assert.equal(injectedHide, true);
  const aliases = await modelsDb.getModelAliases();
  assert.equal(aliases["race-model"], undefined);
  assert.equal(aliases["r8race-race-model"], undefined);
});

test("[R8.3 P2] combo builderOptions & getModelIsHidden keep defaultHidden exact", async () => {
  const kiloConn = await createConn("kilocode");
  await seedSynced("kilocode", kiloConn.id, ["vendor/Model-X"]);
  await enableFor("kilocode");
  assert.equal(
    (
      await pmRoute.POST(
        pmReq("POST", { provider: "kilocode", modelId: "vendor/model-x", source: "imported" })
      )
    ).status,
    200
  );
  assert.equal(modelsDb.getModelIsHidden("kilocode", "vendor/Model-X"), false);
  assert.equal(modelsDb.getModelIsHidden("kilocode", "vendor/model-x"), true);

  const kcConn = await createConn("kc");
  await seedSynced("kc", kcConn.id, ["vendor/canonical-hidden", "vendor/kc-visible"]);
  compatDb.applyDefaultHiddenCompatOverridesSync({
    canonicalId: "kilocode",
    providerKeys: ["kilocode", "kc"],
    newIds: new Set(["vendor/canonical-hidden"]),
  });

  const builder = await getComboBuilderOptions();
  const pickIds = (id: string) =>
    builder.providers.find((p) => p.providerId === id)?.models.map((m) => m.id) ?? [];
  assert.ok(pickIds("kilocode").includes("vendor/Model-X"));
  assert.ok(!pickIds("kilocode").includes("vendor/model-x"));
  assert.ok(!pickIds("kc").includes("vendor/canonical-hidden"));
  assert.ok(pickIds("kc").includes("vendor/kc-visible"));
});

test("[R8.4 P2] DELETE /api/provider-models?all=true clears state atomically", async () => {
  const conn = await createConn("openrouter");
  await modelsDb.addCustomModel("openrouter", "custom-a", "custom-a", "manual");
  await seedSynced("openrouter", conn.id, ["synced-b"]);
  compatDb.recordSeenModelIdsSync("openrouter", ["openrouter"], ["synced-b", "custom-a"]);
  await modelsDb.setModelAlias("synced-b", "openrouter/synced-b");

  const db = core.getDbInstance();
  db.exec(`CREATE TEMP TRIGGER r8_fail_alias_delete BEFORE DELETE ON key_value
    WHEN OLD.namespace = 'modelAliases' BEGIN SELECT RAISE(ABORT, 'injected alias failure'); END;`);
  try {
    assert.equal(
      (await pmRoute.DELETE(pmReq("DELETE", undefined, "provider=openrouter&all=true"))).status,
      500
    );
  } finally {
    db.exec("DROP TRIGGER IF EXISTS r8_fail_alias_delete;");
  }

  assert.ok(compatDb.readSeenModelIdsForKey("openrouter").includes("synced-b"));
  assert.equal(((await modelsDb.getCustomModels("openrouter")) as unknown[]).length, 1);
  assert.equal((await modelsDb.getSyncedAvailableModels("openrouter")).length, 1);
  assert.equal((await modelsDb.getModelAliases())["synced-b"], "openrouter/synced-b");

  const okRes = await pmRoute.DELETE(pmReq("DELETE", undefined, "provider=openrouter&all=true"));
  assert.equal(okRes.status, 200);
  const body = (await okRes.json()) as {
    cleared: boolean;
    syncedAvailableModelListsRemoved: number;
    aliasChanges: { removed: string[] };
  };
  assert.equal(body.cleared, true);
  assert.equal(body.syncedAvailableModelListsRemoved, 1);
  assert.ok(body.aliasChanges.removed.includes("synced-b"));
  assert.deepEqual(compatDb.readSeenModelIdsForKey("openrouter"), []);
  assert.deepEqual(await modelsDb.getCustomModels("openrouter"), []);
  assert.deepEqual(await modelsDb.getSyncedAvailableModels("openrouter"), []);
  assert.equal((await modelsDb.getModelAliases())["synced-b"], undefined);
});

test("[R8.5 P2] PUT /api/provider-models allows null clears on compatByProtocol", async () => {
  await modelsDb.addCustomModel("kilocode", "compat-model", "compat-model", "manual");
  const init = {
    openai: {
      normalizeToolCallId: true,
      preserveOpenAIDeveloperRole: true,
      upstreamHeaders: { "X-Custom": "1" },
    },
    claude: { normalizeToolCallId: true },
  };
  await modelsDb.updateCustomModel("kilocode", "compat-model", { compatByProtocol: init });
  modelsDb.mergeModelCompatOverride("kilocode", "compat-model", { compatByProtocol: init });
  modelsDb.mergeModelCompatOverride("kc", "compat-model", { compatByProtocol: init });

  const putCompat = (compatByProtocol: unknown) =>
    pmRoute.PUT(pmReq("PUT", { provider: "kilocode", modelId: "compat-model", compatByProtocol }));

  assert.equal(
    (
      await putCompat({
        openai: {
          upstreamHeaders: null,
          preserveOpenAIDeveloperRole: null,
          normalizeToolCallId: null,
        },
      })
    ).status,
    200
  );
  assert.equal(modelsDb.getModelNormalizeToolCallId("kilocode", "compat-model", "openai"), false);
  assert.equal(
    modelsDb.getModelPreserveOpenAIDeveloperRole("kilocode", "compat-model", "openai"),
    undefined
  );
  assert.deepEqual(modelsDb.getModelUpstreamExtraHeaders("kilocode", "compat-model", "openai"), {});
  assert.equal(modelsDb.getModelNormalizeToolCallId("kilocode", "compat-model", "claude"), true);

  assert.equal((await putCompat({ claude: null })).status, 200);
  assert.equal(modelsDb.getModelNormalizeToolCallId("kilocode", "compat-model", "claude"), false);
  assert.equal(
    modelsDb.getModelCompatOverrides("kc").find((e) => e.id === "compat-model"),
    undefined
  );

  await modelsDb.updateCustomModel("kilocode", "compat-model", {
    compatByProtocol: { openai: { normalizeToolCallId: true } },
  });
  modelsDb.mergeModelCompatOverride("kc", "compat-model", {
    compatByProtocol: { openai: { normalizeToolCallId: true } },
  });
  assert.equal((await putCompat(null)).status, 200);
  assert.equal(modelsDb.getModelNormalizeToolCallId("kilocode", "compat-model", "openai"), false);
  const rows = (await modelsDb.getCustomModels("kilocode")) as Array<Record<string, unknown>>;
  assert.equal(rows.find((r) => r.id === "compat-model")?.compatByProtocol, undefined);
  assert.equal(
    modelsDb.getModelCompatOverrides("kc").find((e) => e.id === "compat-model"),
    undefined
  );
});

test("[R8.6 P3] standalone applyDefaultHiddenToNewDiscoveredModels preserves seen history", async () => {
  const conn = await createConn("openrouter");
  await enableFor("openrouter");
  const hidden = await applyDefaultHiddenToNewDiscoveredModels(
    "openrouter",
    new Set(["known-visible"]),
    ["known-visible", "brand-new"],
    { providerDefaultHiddenModels: { openrouter: true } }
  );
  assert.deepEqual([...hidden], ["brand-new"]);

  const seen = compatDb.readSeenModelIdsForKey("openrouter");
  assert.ok(seen.includes("known-visible") && seen.includes("brand-new"));

  await persistDiscoveredModels("openrouter", conn.id, []);
  await persistDiscoveredModels("openrouter", conn.id, [
    { id: "known-visible" },
    { id: "later-brand-new" },
  ]);
  assert.equal(modelsDb.getModelIsHidden("openrouter", "known-visible"), false);
  assert.equal(modelsDb.getModelIsHidden("openrouter", "later-brand-new"), true);
});
