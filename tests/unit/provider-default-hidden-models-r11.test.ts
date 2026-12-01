/** Round 11 closure regression suite (6 Codex R10 P2s + P3 read-only settings). */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { makeManagementSessionRequest } from "../helpers/managementSession.ts";

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-default-hidden-r11-"));
process.env.DATA_DIR = DIR;
process.env.API_KEY_SECRET ||= "test-default-hidden-r11-secret-" + Date.now();

const core = await import("../../src/lib/db/core.ts");
const readCache = await import("../../src/lib/db/readCache.ts");
const settingsDb = await import("../../src/lib/db/settings.ts");
const modelsDb = await import("../../src/lib/db/models.ts");
const orBase = await import("../../src/lib/db/models/openrouterBaseline.ts");
const providersDb = await import("../../src/lib/db/providers.ts");
const apiKeysDb = await import("../../src/lib/db/apiKeys.ts");
const poolsDb = await import("../../src/lib/db/quotaPools.ts");
const groupsDb = await import("../../src/lib/db/quotaGroups.ts");
const { syncQuotaCombos } = await import("../../src/lib/quota/quotaCombos.ts");
const { isQuotaModelName } = await import("../../src/lib/quota/quotaModelNaming.ts");
const { importManagedModels } = await import("../../src/lib/providerModels/managedModelImport.ts");
const { isProviderDefaultHiddenModelsEnabled: isOrOptIn } =
  await import("../../src/shared/utils/providerDefaultHiddenModels.ts");
const orCatalog = await import("../../src/lib/catalog/openrouterCatalog.ts");
const { isComboModelVisible } = await import("../../open-sse/services/combo/comboVisibility.ts");
const { expandAutoComboCandidatePool } =
  await import("../../open-sse/services/combo/autoStrategy.ts");
const pmRoute = await import("../../src/app/api/provider-models/route.ts");
const settingsRoute = await import("../../src/app/api/settings/route.ts");
const v1Catalog = await import("../../src/app/api/v1/models/catalog.ts");

const origFetch = globalThis.fetch;
const cachePath = () => path.join(DIR, "cache", "openrouter-catalog.json");

const cleanup = () => {
  globalThis.fetch = origFetch;
  v1Catalog.__resetCatalogBuilderRunsForTest();
  apiKeysDb.resetApiKeyState();
  core.resetDbInstance();
  fs.rmSync(DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
};

test.beforeEach(() => {
  cleanup();
  fs.mkdirSync(DIR, { recursive: true });
});
test.after(cleanup);

const createConn = async (provider: string) =>
  (await providersDb.createProviderConnection({
    provider,
    authType: "apikey",
    name: `${provider}-${Math.random().toString(16).slice(2, 8)}`,
    apiKey: `sk-r11-${Math.random().toString(16).slice(2, 10)}`,
    isActive: true,
    testStatus: "active",
    providerSpecificData: {},
  })) as { id: string };

const seedSynced = (provider: string, cid: string, ids: string[]) =>
  modelsDb.replaceSyncedAvailableModelsForConnection(
    provider,
    cid,
    ids.map((id) => ({ id, name: id, source: "imported" }))
  );

const pmReq = (method: string, body?: unknown, query = "") =>
  new Request(`http://localhost/api/provider-models${query ? `?${query}` : ""}`, {
    method,
    ...(body !== undefined
      ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }
      : {}),
  });

const writeOrCache = (entries: Array<string | { id: string; name?: string }>) => {
  fs.mkdirSync(path.dirname(cachePath()), { recursive: true });
  const data = entries.map((e) => (typeof e === "string" ? { id: e, name: e } : e));
  fs.writeFileSync(cachePath(), JSON.stringify({ fetchedAt: new Date().toISOString(), data }));
};

type Prep = ReturnType<typeof core.getDbInstance>["prepare"];
async function withPrep<T>(
  hook: (orig: Prep, sql: string) => ReturnType<Prep>,
  run: () => Promise<T>
): Promise<T> {
  const db = core.getDbInstance();
  const orig = db.prepare.bind(db);
  (db as unknown as { prepare: Prep }).prepare = ((sql: string) => hook(orig, sql)) as Prep;
  try {
    return await run();
  } finally {
    (db as unknown as { prepare: Prep }).prepare = orig;
  }
}

const patchSettings = async (body: Record<string, unknown>) =>
  settingsRoute.PATCH(
    await makeManagementSessionRequest("http://localhost/api/settings", { method: "PATCH", body })
  );

const fetchV1Ids = async () => {
  const res = await v1Catalog.getUnifiedModelsResponse(
    new Request("http://localhost/api/v1/models")
  );
  assert.equal(res.status, 200);
  return ((await res.json()) as { data: Array<{ id: string }> }).data.map((m) => m.id);
};

test("[R11.1 P2] plain DELETE custom overlay preserves discovery hide when synced row remains", async () => {
  const conn = await createConn("kilocode");
  await settingsDb.updateSettings({ providerDefaultHiddenModels: { kilocode: true } });
  await importManagedModels({
    providerId: "kilocode",
    connectionId: conn.id,
    fetchedModels: [{ id: "vendor/keep-hid", name: "Keep Hid" }],
    mode: "sync",
    clearSyncedOnEmpty: true,
  });
  const postBody = { provider: "kilocode", modelId: "vendor/keep-hid", source: "imported" };
  assert.equal((await pmRoute.POST(pmReq("POST", postBody))).status, 200);

  const delQ = "provider=kilocode&model=vendor%2Fkeep-hid";
  assert.equal((await pmRoute.DELETE(pmReq("DELETE", undefined, delQ))).status, 200);
  const custom = await modelsDb.getCustomModels("kilocode");
  const synced = await modelsDb.getSyncedAvailableModels("kilocode");
  assert.equal(
    custom.some((m) => m.id === "vendor/keep-hid"),
    false
  );
  assert.equal(
    synced.some((m) => m.id === "vendor/keep-hid"),
    true
  );
  assert.equal(modelsDb.getModelIsHidden("kilocode", "vendor/keep-hid"), true);
  const compat = modelsDb
    .getModelCompatOverrides("kilocode")
    .find((e) => e.id === "vendor/keep-hid");
  assert.deepEqual([compat?.isHidden, compat?.defaultHidden], [true, true]);

  assert.equal(
    (await fetchV1Ids()).some((id) => id.includes("vendor/keep-hid")),
    false
  );
  const auto = await expandAutoComboCandidatePool([], {
    autoConfig: { candidatePool: ["kilocode/*"] },
  });
  assert.equal(
    auto.some((t) => String(t.modelStr).includes("vendor/keep-hid")),
    false
  );

  // Fallback when visibility lived only on removed custom row
  await seedSynced("kilocode", conn.id, ["vendor/keep-hid", "vendor/row-only-hid"]);
  modelsDb.addCustomModelWithDefaultHiddenSync({
    providerId: "kilocode",
    canonicalId: "kilocode",
    newModel: {
      id: "vendor/row-only-hid",
      name: "R",
      source: "imported",
      isHidden: true,
      defaultHidden: true,
    },
    shouldDefaultHide: true,
  });
  modelsDb.removeModelCompatOverride("kilocode", "vendor/row-only-hid");
  const rowQ = "provider=kilocode&model=vendor%2Frow-only-hid";
  assert.equal((await pmRoute.DELETE(pmReq("DELETE", undefined, rowQ))).status, 200);
  assert.equal(modelsDb.getModelIsHidden("kilocode", "vendor/row-only-hid"), true);
});

test("[R11.2 P2] authoritative empty sync preserves manual custom aliases while pruning stale/hidden", async () => {
  const conn = await createConn("openrouter");
  await seedSynced("openrouter", conn.id, ["vendor/stale"]);
  await modelsDb.setModelAlias("stale", "openrouter/vendor/stale");
  await modelsDb.addCustomModel("openrouter", "vendor/manual-keep", "Keep", "manual");
  await modelsDb.setModelAlias("my-fast", "openrouter/vendor/manual-keep");
  await modelsDb.addCustomModel("openrouter", "vendor/manual-hid", "Hid", "manual");
  modelsDb.setModelIsHidden("openrouter", "vendor/manual-hid", true);
  await modelsDb.setModelAlias("hid-fast", "openrouter/vendor/manual-hid");

  await importManagedModels({
    providerId: "openrouter",
    connectionId: conn.id,
    fetchedModels: [],
    mode: "sync",
    clearSyncedOnEmpty: true,
  });

  const aliases = await modelsDb.getModelAliases();
  assert.equal(aliases["stale"], undefined);
  assert.equal(aliases["hid-fast"], undefined);
  assert.equal(aliases["my-fast"], "openrouter/vendor/manual-keep");
  const manual = Object.values(aliases).filter((t) => t === "openrouter/vendor/manual-keep");
  assert.equal(manual.length, 1);
});

test("[R11.3 P2+P3] OpenRouter baseline TX atomicity + zero INITIAL_PASSWORD cache-hit writes", async () => {
  writeOrCache(["pre/a"]);
  const rev0 = await settingsDb.getSettingsRevision();
  const failBaseline = (match: string) => (orig: Prep, sql: string) => {
    const stmt = orig(sql);
    if (!sql.includes(match)) return stmt;
    return {
      ...stmt,
      run: (...args: unknown[]) => {
        if (args[0] === "openrouterCatalogBaseline") throw new Error("baseline failure");
        return stmt.run(...args);
      },
    } as typeof stmt;
  };
  const isEnabled = async () =>
    isOrOptIn((await settingsDb.getSettings()) as Record<string, unknown>, "openrouter");

  const failOn = await withPrep(failBaseline("INSERT OR REPLACE INTO key_value"), () =>
    patchSettings({ providerDefaultHiddenModels: { openrouter: true }, expectedRevision: rev0 })
  );
  assert.equal(failOn.status, 500);
  assert.equal(await settingsDb.getSettingsRevision(), rev0);
  assert.equal(await isEnabled(), false);
  assert.equal(orBase.isOpenRouterOptInBaselineSeededSync(), false);

  const okOn = await patchSettings({
    providerDefaultHiddenModels: { openrouter: true },
    expectedRevision: rev0,
  });
  assert.equal(okOn.status, 200);
  const rev1 = await settingsDb.getSettingsRevision();
  assert.equal(rev1, rev0 + 1);
  assert.equal(orBase.isOpenRouterOptInBaselineSeededSync(), true);

  const failOff = await withPrep(failBaseline("DELETE FROM key_value"), () =>
    patchSettings({ providerDefaultHiddenModels: { openrouter: false }, expectedRevision: rev1 })
  );
  assert.equal(failOff.status, 500);
  assert.equal(await settingsDb.getSettingsRevision(), rev1);
  assert.equal(await isEnabled(), true);
  assert.equal(orBase.isOpenRouterOptInBaselineSeededSync(), true);

  // [P3] Fresh uninitialized DB + INITIAL_PASSWORD + disabled policy writes 0 onboarding rows
  cleanup();
  fs.mkdirSync(DIR, { recursive: true });
  writeOrCache(["pre/a"]);
  const prevPw = process.env.INITIAL_PASSWORD;
  process.env.INITIAL_PASSWORD = "r11-headless-password";
  try {
    assert.equal((await orCatalog.getOpenRouterCatalog()).fromCache, true);
    assert.deepEqual(
      settingsDb.readPersistedSettingsKeysSync(["setupComplete", "requireLogin"]),
      {}
    );
  } finally {
    if (prevPw === undefined) delete process.env.INITIAL_PASSWORD;
    else process.env.INITIAL_PASSWORD = prevPw;
  }
});

test("[R11.4 P2] OpenRouter catalog trims untrimmed IDs consistently across cache and /v1/models", async () => {
  await createConn("openrouter");
  writeOrCache(["pre/a"]);
  assert.equal(
    (await patchSettings({ providerDefaultHiddenModels: { openrouter: true } })).status,
    200
  );

  writeOrCache([
    { id: "pre/a", name: "Pre A" },
    { id: "external/spaced ", name: "Spaced" },
  ]);
  const cat = await orCatalog.getOpenRouterCatalog();
  assert.deepEqual(
    cat.data.map((m) => m.id),
    ["pre/a", "external/spaced"]
  );
  assert.equal(modelsDb.getModelIsHidden("openrouter", "external/spaced"), true);

  const ids = await fetchV1Ids();
  assert.equal(ids.includes("openrouter/pre/a"), true);
  assert.equal(
    ids.some((id) => id.includes("external/spaced")),
    false
  );
});

test("[R11.5 P2] quota-exclusive /v1/models path enforces snapshot guard and never caches 503", async () => {
  const group = groupsDb.createGroup("R11Guard");
  const conn = await createConn("glm");
  const pool = poolsDb.createPool({ connectionId: conn.id, name: "R11Guard", groupId: group.id });
  await syncQuotaCombos(pool.id);
  const key = await apiKeysDb.createApiKey("R11 Quota Key", "machine-r11-quota");
  await apiKeysDb.updateApiKeyPermissions(key.id, { allowedQuotas: [pool.id] });
  const req = () =>
    new Request("http://localhost/api/v1/models", {
      headers: { Authorization: `Bearer ${key.key}` },
    });

  let bumps = 0;
  const conflictRes = await withPrep(
    (orig, sql) => {
      const stmt = orig(sql);
      if (!sql.includes("FROM quota_pools WHERE id = ?")) return stmt;
      return {
        ...stmt,
        get: (...args: unknown[]) => {
          bumps += 1;
          readCache.invalidateModelCatalogCache();
          return stmt.get(...args);
        },
      } as typeof stmt;
    },
    () => {
      v1Catalog.__resetCatalogBuilderRunsForTest();
      return v1Catalog.getUnifiedModelsResponse(req());
    }
  );

  assert.ok(bumps >= 3, `expected >= 3 quota build attempts, saw ${bumps}`);
  assert.equal(conflictRes.status, 503);
  assert.equal(conflictRes.headers.get("retry-after"), "1");
  const errBody = (await conflictRes.json()) as { error?: { code?: string } };
  assert.equal(errBody.error?.code, "catalog_snapshot_conflict");

  const okRes = await v1Catalog.getUnifiedModelsResponse(req());
  assert.equal(okRes.status, 200);
  const okData = ((await okRes.json()) as { data: Array<{ id: string }> }).data;
  assert.ok(okData.length > 0 && okData.every((m) => isQuotaModelName(m.id)));
});

test("[R11.6 P2] comboVisibility isolates oc/opencode vs opencode-zen by resolved identity", () => {
  const zenHidden = new Map<string, Set<string>>([["opencode-zen", new Set(["vendor-model"])]]);
  assert.equal(isComboModelVisible("opencode/vendor-model", "oc", zenHidden), true);
  assert.equal(isComboModelVisible("opencode/vendor-model", "opencode-zen", zenHidden), false);
  assert.equal(isComboModelVisible("oc/vendor-model", "oc", zenHidden), true);

  const freeHidden = new Map<string, Set<string>>([["opencode", new Set(["vendor-model"])]]);
  assert.equal(isComboModelVisible("opencode/vendor-model", "opencode-zen", freeHidden), true);
  assert.equal(isComboModelVisible("opencode/vendor-model", null, freeHidden), true);
  assert.equal(isComboModelVisible("oc/vendor-model", "oc", freeHidden), false);
  assert.equal(isComboModelVisible("oc/vendor-model", null, freeHidden), false);

  const kiloHidden = new Map<string, Set<string>>([["kilocode", new Set(["vendor-model"])]]);
  assert.equal(isComboModelVisible("kilocode/vendor-model", "kc", kiloHidden), false);
  assert.equal(isComboModelVisible("kc/vendor-model", "kilocode", kiloHidden), false);
});
