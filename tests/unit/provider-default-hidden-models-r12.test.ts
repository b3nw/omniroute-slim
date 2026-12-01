/** Round 12 closure regression suite (5 Codex R11 blocking P2s). */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { makeManagementSessionRequest } from "../helpers/managementSession.ts";

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-default-hidden-r12-"));
process.env.DATA_DIR = DIR;
process.env.API_KEY_SECRET ||= "test-default-hidden-r12-secret-" + Date.now();

const core = await import("../../src/lib/db/core.ts");
const readCache = await import("../../src/lib/db/readCache.ts");
const settingsDb = await import("../../src/lib/db/settings.ts");
const modelsDb = await import("../../src/lib/db/models.ts");
const orBase = await import("../../src/lib/db/models/openrouterBaseline.ts");
const providersDb = await import("../../src/lib/db/providers.ts");
const apiKeysDb = await import("../../src/lib/db/apiKeys.ts");
const { importManagedModels } = await import("../../src/lib/providerModels/managedModelImport.ts");
const orCatalog = await import("../../src/lib/catalog/openrouterCatalog.ts");
const { getComboBuilderOptions } = await import("../../src/lib/combos/builderOptions.ts");
const { isComboModelVisible } = await import("../../open-sse/services/combo/comboVisibility.ts");
const { normalizeAntigravityModelsResponse } =
  await import("../../src/app/api/providers/[id]/models/discovery/normalizers.ts");
const connModelsRoute = await import("../../src/app/api/providers/[id]/models/route.ts");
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

const createConn = async (provider: string, providerSpecificData: Record<string, unknown> = {}) =>
  (await providersDb.createProviderConnection({
    provider,
    authType: "apikey",
    name: `${provider}-${Math.random().toString(16).slice(2, 8)}`,
    apiKey: `sk-r12-${Math.random().toString(16).slice(2, 10)}`,
    isActive: true,
    testStatus: "active",
    providerSpecificData,
  })) as { id: string };

const seedSynced = (
  provider: string,
  cid: string,
  items: Array<string | { id: string; name?: string; supportedThinkingEfforts?: string[] }>
) =>
  modelsDb.replaceSyncedAvailableModelsForConnection(
    provider,
    cid,
    items.map((item) =>
      typeof item === "string"
        ? { id: item, name: item, source: "imported" }
        : { name: item.name ?? item.id, source: "imported", ...item }
    )
  );

const stubUpstream = (fn: (url: string) => Response | Promise<Response>) => {
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.includes("__readiness_probe__")) return new Response(null, { status: 404 });
    if (url.includes("/api/providers/")) throw new TypeError("fetch failed");
    return fn(url);
  }) as typeof fetch;
};

const getConnModels = (id: string, query = "") =>
  connModelsRoute.GET(
    new Request(`http://localhost/api/providers/${id}/models${query ? `?${query}` : ""}`),
    { params: Promise.resolve({ id }) }
  );

const writeOrCache = (entries: Array<string | { id: string; name?: string }>) => {
  fs.mkdirSync(path.dirname(cachePath()), { recursive: true });
  const data = entries.map((e) => (typeof e === "string" ? { id: e, name: e } : e));
  fs.writeFileSync(cachePath(), JSON.stringify({ fetchedAt: new Date().toISOString(), data }));
};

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

test("[R12.1 P2] GET /api/providers/[id]/models trims discovery IDs and filters hidden on excludeHidden=true", async () => {
  const agyArr = normalizeAntigravityModelsResponse({
    models: [{ id: " gemini-3-pro ", displayName: "Gemini 3 Pro" }],
  });
  assert.deepEqual(
    agyArr.map((m) => m.id),
    ["gemini-3-pro"]
  );
  const agyObj = normalizeAntigravityModelsResponse({
    models: { " gemini-3-flash ": { displayName: "Gemini 3 Flash" } },
  });
  assert.deepEqual(
    agyObj.map((m) => m.id),
    ["gemini-3-flash"]
  );

  const conn = await createConn("kilocode", { autoFetchModels: true });
  await seedSynced("kilocode", conn.id, ["vendor/existing"]);
  await settingsDb.updateSettings({ providerDefaultHiddenModels: { kilocode: true } });

  stubUpstream(() =>
    Response.json({
      data: [
        { id: "vendor/existing", name: "Existing" },
        { id: " vendor/new-model ", name: "New" },
      ],
    })
  );

  const hiddenRes = await getConnModels(conn.id, "refresh=true&excludeHidden=true");
  assert.equal(hiddenRes.status, 200);
  const hiddenBody = (await hiddenRes.json()) as {
    source: string;
    models: Array<{ id: string }>;
  };
  assert.equal(hiddenBody.source, "api");
  const returnedIds = hiddenBody.models.map((m) => m.id);
  assert.ok(returnedIds.includes("vendor/existing"));
  assert.equal(
    returnedIds.some((id) => id.trim() === "vendor/new-model"),
    false
  );
  assert.equal(modelsDb.getModelIsHidden("kilocode", "vendor/new-model"), true);

  await settingsDb.updateSettings({ providerDefaultHiddenModels: { kilocode: false } });
  stubUpstream(() =>
    Response.json({ data: [{ id: " vendor/raw-visible ", name: "Raw Visible" }] })
  );
  const visibleRes = await getConnModels(conn.id, "refresh=true");
  assert.equal(visibleRes.status, 200);
  const visibleIds = ((await visibleRes.json()) as { models: Array<{ id: string }> }).models.map(
    (m) => m.id
  );
  assert.ok(visibleIds.includes("vendor/raw-visible"));
  assert.equal(visibleIds.includes(" vendor/raw-visible "), false);
});

test("[R12.2 P2] cross-key visibility precedence matches /v1/models across all catalog readers", async () => {
  const conn = await createConn("kilocode");
  const ids = ["vendor/cross-compat", "vendor/cross-custom", "vendor/same-key"];
  await seedSynced("kilocode", conn.id, ids);

  // 1. kilocode compat isHidden:true + kc compat isHidden:false -> visible
  modelsDb.mergeModelCompatOverride("kilocode", "vendor/cross-compat", { isHidden: true });
  modelsDb.mergeModelCompatOverride("kc", "vendor/cross-compat", { isHidden: false });

  // 2. kilocode custom isHidden:true + kc compat isHidden:false -> visible
  await modelsDb.addCustomModel("kilocode", "vendor/cross-custom", "Cross Custom", "manual");
  await modelsDb.updateCustomModel("kilocode", "vendor/cross-custom", { isHidden: true });
  modelsDb.mergeModelCompatOverride("kc", "vendor/cross-custom", { isHidden: false });

  // 3. same-key kilocode custom isHidden:true overrides kilocode compat isHidden:false -> hidden
  modelsDb.mergeModelCompatOverride("kilocode", "vendor/same-key", { isHidden: false });
  await modelsDb.addCustomModel("kilocode", "vendor/same-key", "Same Key", "manual");
  await modelsDb.updateCustomModel("kilocode", "vendor/same-key", { isHidden: true });

  const expected = new Map<string, boolean>([
    ["vendor/cross-compat", false],
    ["vendor/cross-custom", false],
    ["vendor/same-key", true],
  ]);

  const setKiloFirst = modelsDb.getHiddenModelIdSetAcrossKeysSync(["kilocode", "kc"], ids);
  const setKcFirst = modelsDb.getHiddenModelIdSetAcrossKeysSync(["kc", "kilocode"], ids);
  const checker = modelsDb.createProviderHiddenModelChecker("kilocode");

  const discRes = await getConnModels(conn.id, "excludeHidden=true");
  assert.equal(discRes.status, 200);
  const discIds = new Set(
    ((await discRes.json()) as { models: Array<{ id: string }> }).models.map((m) => m.id)
  );
  const v1Ids = await fetchV1Ids();

  for (const id of ids) {
    const exp = expected.get(id)!;
    assert.equal(setKiloFirst.has(id), exp, `set(kilocode,kc) mismatch for ${id}`);
    assert.equal(setKcFirst.has(id), exp, `set(kc,kilocode) mismatch for ${id}`);
    assert.equal(modelsDb.getModelIsHidden("kilocode", id), exp, `getModelIsHidden(kilo) ${id}`);
    assert.equal(modelsDb.getModelIsHidden("kc", id), exp, `getModelIsHidden(kc) ${id}`);
    assert.equal(
      modelsDb.getModelIsHiddenAcrossKeys(["kilocode", "kc"], id),
      exp,
      `acrossKeys ${id}`
    );
    assert.equal(checker(id), exp, `checker ${id}`);
    assert.equal(!discIds.has(id), exp, `discovery excludeHidden mismatch for ${id}`);
    assert.equal(
      !v1Ids.some((entry) => entry === `kilocode/${id}` || entry === `kc/${id}`),
      exp,
      `/v1/models mismatch for ${id}`
    );
  }
});

test("[R12.3 P2] OpenRouter retains pre-opt-in discovery history without settings or cache-version side effects", async () => {
  const prevPw = process.env.INITIAL_PASSWORD;
  process.env.INITIAL_PASSWORD = "r12-headless-password";
  try {
    writeOrCache(["openrouter/transient-a", "openrouter/steady-c"]);
    const v0 = readCache.getModelCatalogCacheVersion();
    const first = await orCatalog.getOpenRouterCatalog();
    assert.equal(first.fromCache, true);
    assert.equal(readCache.getModelCatalogCacheVersion(), v0);
    assert.deepEqual(modelsDb.getModelCompatOverrides("openrouter"), []);
    assert.equal(orBase.isOpenRouterOptInBaselineSeededSync(), false);
    assert.deepEqual(
      settingsDb.readPersistedSettingsKeysSync(["setupComplete", "requireLogin"]),
      {}
    );

    // Drop transient-a from cache while opt-in is still OFF
    writeOrCache(["openrouter/steady-c"]);
    const second = await orCatalog.getOpenRouterCatalog();
    assert.equal(second.fromCache, true);
    assert.equal(readCache.getModelCatalogCacheVersion(), v0);
  } finally {
    if (prevPw === undefined) delete process.env.INITIAL_PASSWORD;
    else process.env.INITIAL_PASSWORD = prevPw;
  }

  await createConn("openrouter");
  assert.equal(
    (await patchSettings({ providerDefaultHiddenModels: { openrouter: true } })).status,
    200
  );

  // Restore transient-a alongside genuinely brand-new model after opt-in
  writeOrCache(["openrouter/steady-c", "openrouter/transient-a", "openrouter/brand-new-b"]);
  const afterOptIn = await orCatalog.getOpenRouterCatalog();
  assert.equal(afterOptIn.fromCache, true);
  assert.equal(modelsDb.getModelIsHidden("openrouter", "openrouter/transient-a"), false);
  assert.equal(modelsDb.getModelIsHidden("openrouter", "openrouter/brand-new-b"), true);
  const newCompat = modelsDb
    .getModelCompatOverrides("openrouter")
    .find((e) => e.id === "openrouter/brand-new-b");
  assert.deepEqual([newCompat?.isHidden, newCompat?.defaultHidden], [true, true]);

  const v1Ids = await fetchV1Ids();
  assert.equal(
    v1Ids.some((id) => id.includes("openrouter/transient-a")),
    true
  );
  assert.equal(
    v1Ids.some((id) => id.includes("openrouter/brand-new-b")),
    false
  );
});

test("[R12.4 P2] combo builder omits effort variants of hidden synced and static models", async () => {
  const kiloConn = await createConn("kilocode");
  await createConn("xai");
  await seedSynced("kilocode", kiloConn.id, [
    { id: "vendor/vis-reasoner", name: "Vis Reasoner", supportedThinkingEfforts: ["high"] },
  ]);
  await settingsDb.updateSettings({ providerDefaultHiddenModels: { kilocode: true } });
  await importManagedModels({
    providerId: "kilocode",
    connectionId: kiloConn.id,
    mode: "sync",
    clearSyncedOnEmpty: true,
    fetchedModels: [
      { id: "vendor/vis-reasoner", name: "Vis Reasoner", supportedThinkingEfforts: ["high"] },
      { id: "vendor/hid-reasoner", name: "Hid Reasoner", supportedThinkingEfforts: ["high"] },
    ],
  });
  modelsDb.setModelIsHidden("kilocode", "vendor/vis-reasoner-high", true);
  modelsDb.setModelIsHidden("xai", "grok-4.6", true);

  const builder = await getComboBuilderOptions();
  const pickIds = (providerId: string) =>
    new Set(builder.providers.find((p) => p.providerId === providerId)?.models.map((m) => m.id));

  const kiloIds = pickIds("kilocode");
  assert.equal(kiloIds.has("vendor/hid-reasoner"), false);
  assert.equal(kiloIds.has("vendor/hid-reasoner-high"), false);
  assert.equal(kiloIds.has("vendor/vis-reasoner"), true);
  assert.equal(kiloIds.has("vendor/vis-reasoner-high"), false);

  const xaiIds = pickIds("xai");
  assert.equal(xaiIds.has("grok-4.6"), false);
  assert.equal(xaiIds.has("grok-4.6-high"), false);
  assert.equal(xaiIds.has("grok-4.6-xhigh"), false);
});

test("[R12.5 P2] comboVisibility resolves explicit providerId as storage identity for opencode/oc/opencode-zen", () => {
  const ocHidden = new Map<string, Set<string>>([
    ["oc", new Set(["big-pickle", "vendor-model", "opencode/vendor-model"])],
  ]);
  assert.equal(isComboModelVisible("oc/big-pickle", "opencode", ocHidden), false);
  assert.equal(isComboModelVisible("vendor-model", "opencode", ocHidden), false);
  assert.equal(isComboModelVisible("opencode/vendor-model", "oc", ocHidden), false);
  assert.equal(isComboModelVisible("opencode/vendor-model", "opencode", ocHidden), true);
  assert.equal(isComboModelVisible("opencode/vendor-model", "opencode-zen", ocHidden), true);
  assert.equal(isComboModelVisible("opencode/vendor-model", null, ocHidden), true);

  const opencodeHidden = new Map<string, Set<string>>([
    ["opencode", new Set(["big-pickle", "vendor-model", "opencode/vendor-model"])],
  ]);
  assert.equal(isComboModelVisible("oc/big-pickle", "opencode", opencodeHidden), false);
  assert.equal(isComboModelVisible("vendor-model", "opencode", opencodeHidden), false);
  assert.equal(isComboModelVisible("opencode/vendor-model", "oc", opencodeHidden), false);
  assert.equal(isComboModelVisible("opencode/vendor-model", "opencode", opencodeHidden), true);
  assert.equal(isComboModelVisible("opencode/vendor-model", "opencode-zen", opencodeHidden), true);
  assert.equal(isComboModelVisible("opencode/vendor-model", null, opencodeHidden), true);

  const zenHidden = new Map<string, Set<string>>([
    ["opencode-zen", new Set(["big-pickle", "vendor-model"])],
  ]);
  assert.equal(isComboModelVisible("oc/big-pickle", "opencode", zenHidden), true);
  assert.equal(isComboModelVisible("vendor-model", "opencode", zenHidden), true);
  assert.equal(isComboModelVisible("opencode/vendor-model", "oc", zenHidden), true);
  assert.equal(isComboModelVisible("opencode/vendor-model", "opencode", zenHidden), false);
  assert.equal(isComboModelVisible("opencode/vendor-model", "opencode-zen", zenHidden), false);
  assert.equal(isComboModelVisible("opencode/vendor-model", null, zenHidden), false);
});
