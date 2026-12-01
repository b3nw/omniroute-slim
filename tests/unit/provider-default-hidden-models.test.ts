/**
 * Per-provider "hide newly discovered models by default"
 * (settings.providerDefaultHiddenModels → src/lib/providerModels/defaultHiddenModels.ts).
 *
 * Covers the settings contract, canonical/alias key resolution, the batched
 * compat write, and every discovery/import write path: persistDiscoveredModels,
 * importManagedModels, the Volcano Ark console branch of sync-models, the
 * importFreeModelsOnly cleanup, and POST /api/provider-models (source "imported").
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { makeManagementSessionRequest } from "../helpers/managementSession.ts";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-default-hidden-models-"));
process.env.DATA_DIR = TEST_DATA_DIR;
if (!process.env.API_KEY_SECRET) {
  process.env.API_KEY_SECRET = "test-default-hidden-secret-" + Date.now();
}

const core = await import("../../src/lib/db/core.ts");
const { getSettings, getSettingsRevision, updateSettings } =
  await import("../../src/lib/db/settings.ts");
const modelsDb = await import("../../src/lib/db/models.ts");
const providersDb = await import("../../src/lib/db/providers.ts");
const apiKeysDb = await import("../../src/lib/db/apiKeys.ts");
const { updateSettingsSchema } = await import("../../src/shared/validation/settingsSchemas.ts");
const defaultHidden = await import("../../src/lib/providerModels/defaultHiddenModels.ts");
const { persistDiscoveredModels } = await import("../../src/lib/providerModels/modelDiscovery.ts");
const { importManagedModels } = await import("../../src/lib/providerModels/managedModelImport.ts");
const syncModelsRoute = await import("../../src/app/api/providers/[id]/sync-models/route.ts");
const providerModelsRoute = await import("../../src/app/api/provider-models/route.ts");
const connectionModelsRoute = await import("../../src/app/api/providers/[id]/models/route.ts");
const scheduler = await import("../../src/shared/services/modelSyncScheduler.ts");
const v1ModelsCatalog = await import("../../src/app/api/v1/models/catalog.ts");
const settingsRoute = await import("../../src/app/api/settings/route.ts");
const embeddingsRoute = await import("../../src/app/api/v1/embeddings/route.ts");
const advertised = await import("../../src/sse/services/selfHostedAdvertisedModels.ts");
const undici = await import("undici");

const {
  isProviderDefaultHiddenModelsEnabled,
  collectKnownModelIdsForProvider,
  applyDefaultHiddenToNewDiscoveredModels,
} = defaultHidden;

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

function isHidden(providerId: string, modelId: string) {
  return modelsDb.getModelIsHidden(providerId, modelId);
}

async function createConnection(provider: string, providerSpecificData = {}) {
  return (await providersDb.createProviderConnection({
    provider,
    authType: "apikey",
    name: `${provider}-${Math.random().toString(16).slice(2, 8)}`,
    apiKey: "sk-test-default-hidden",
    isActive: true,
    testStatus: "active",
    providerSpecificData,
  })) as { id: string };
}

async function fetchCatalogIds(): Promise<string[]> {
  const response = await v1ModelsCatalog.getUnifiedModelsResponse(
    new Request("http://localhost/api/v1/models")
  );
  assert.equal(response.status, 200);
  const body = (await response.json()) as { data: Array<{ id: string }> };
  return body.data.map((model) => model.id);
}

// ── Settings contract ────────────────────────────────────────────────────────

test("settings schema accepts a provider → boolean map and rejects malformed entries", () => {
  assert.equal(
    updateSettingsSchema.safeParse({ providerDefaultHiddenModels: { openrouter: true, kc: false } })
      .success,
    true
  );
  assert.equal(updateSettingsSchema.safeParse({}).success, true);
  for (const invalid of [
    { openrouter: "yes" },
    { "": true },
    { "   ": true },
    { ["x".repeat(121)]: true },
  ]) {
    assert.equal(
      updateSettingsSchema.safeParse({ providerDefaultHiddenModels: invalid }).success,
      false,
      `expected ${JSON.stringify(invalid).slice(0, 40)} to be rejected`
    );
  }
});

test("getSettings defaults providerDefaultHiddenModels to {} and round-trips updates", async () => {
  assert.deepEqual((await getSettings()).providerDefaultHiddenModels, {});
  await enableFor("openrouter");
  assert.deepEqual((await getSettings()).providerDefaultHiddenModels, { openrouter: true });
});

test("PATCH /api/settings persists the map under expectedRevision and 409s a stale revision", async () => {
  const snapshot = await settingsRoute.GET(
    await makeManagementSessionRequest("http://localhost/api/settings")
  );
  const { settingsRevision } = (await snapshot.json()) as { settingsRevision: number };

  const patch = async (expectedRevision: number) =>
    settingsRoute.PATCH(
      await makeManagementSessionRequest("http://localhost/api/settings", {
        method: "PATCH",
        body: { providerDefaultHiddenModels: { kilocode: true }, expectedRevision },
      })
    );

  assert.equal((await patch(settingsRevision)).status, 200);
  assert.deepEqual((await getSettings()).providerDefaultHiddenModels, { kilocode: true });

  const stale = await patch(settingsRevision);
  assert.equal(stale.status, 409);
  const body = (await stale.json()) as { error: { code: string } };
  assert.equal(body.error.code, "SETTINGS_REVISION_CONFLICT");
});

test("provider keys resolve canonically with alias and raw-id fallbacks", () => {
  const compatId = "openai-compatible-chat-3f1c2d4e-0000-4000-8000-000000000001";
  const settings = (map: Record<string, boolean>) => ({ providerDefaultHiddenModels: map });

  assert.equal(isProviderDefaultHiddenModelsEnabled(settings({ kilocode: true }), "kc"), true);
  assert.equal(
    isProviderDefaultHiddenModelsEnabled(settings({ kilocode: true }), "kilocode"),
    true
  );
  assert.equal(isProviderDefaultHiddenModelsEnabled(settings({ kc: true }), "kilocode"), true);
  // The canonical key wins over a stale alias key.
  assert.equal(
    isProviderDefaultHiddenModelsEnabled(settings({ kilocode: false, kc: true }), "kc"),
    false
  );
  assert.equal(
    isProviderDefaultHiddenModelsEnabled(settings({ openrouter: true }), "openrouter"),
    true
  );
  assert.equal(
    isProviderDefaultHiddenModelsEnabled(settings({ [compatId]: true }), compatId),
    true
  );
  assert.equal(isProviderDefaultHiddenModelsEnabled(settings({ openrouter: true }), "groq"), false);
  assert.equal(isProviderDefaultHiddenModelsEnabled({}, "openrouter"), false);
  assert.equal(isProviderDefaultHiddenModelsEnabled(undefined, "openrouter"), false);
  assert.equal(
    isProviderDefaultHiddenModelsEnabled({ providerDefaultHiddenModels: [] }, "openrouter"),
    false
  );
});

// ── Core helper ──────────────────────────────────────────────────────────────

test("known set is provider-wide: every connection, custom models, explicit compat flags", async () => {
  await seedSynced("openrouter", "conn-1", ["a/one"]);
  await seedSynced("openrouter", "conn-2", ["a/two"]);
  await modelsDb.addCustomModel("openrouter", "a/custom");
  modelsDb.mergeModelCompatOverride("openrouter", "a/unhidden", { isHidden: false });
  modelsDb.mergeModelCompatOverride("openrouter", "a/tool-flag-only", {
    normalizeToolCallId: true,
  });

  const known = await collectKnownModelIdsForProvider("openrouter");
  assert.deepEqual([...known].sort(), ["a/custom", "a/one", "a/two", "a/unhidden"]);
});

test("disabled provider: helper is a no-op and writes nothing", async () => {
  const hidden = await applyDefaultHiddenToNewDiscoveredModels("groq", new Set(), ["g/new"]);
  assert.equal(hidden.size, 0);
  assert.deepEqual(modelsDb.getModelCompatOverrides("groq"), []);
});

test("injected settings drive the helper without reading the settings table", async () => {
  const hidden = await applyDefaultHiddenToNewDiscoveredModels(
    "groq",
    new Set(["g/old"]),
    ["g/old", "g/new", "g/new", ""],
    { providerDefaultHiddenModels: { groq: true } }
  );
  assert.deepEqual([...hidden], ["g/new"]);
  assert.equal(isHidden("groq", "g/new"), true);
  assert.equal(isHidden("groq", "g/old"), false);
});

test("batch write is single and non-destructive on existing compat flags", async () => {
  modelsDb.mergeModelCompatOverride("openrouter", "a/existing", {
    normalizeToolCallId: true,
    preserveOpenAIDeveloperRole: false,
    upstreamHeaders: { "X-Team": "core" },
  });
  // A brand-new id that already carries a non-visibility compat flag.
  modelsDb.mergeModelCompatOverride("openrouter", "a/new-with-flags", {
    normalizeToolCallId: true,
    upstreamHeaders: { "X-Route": "edge" },
  });
  await enableFor("openrouter");

  const db = core.getDbInstance() as unknown as { prepare: (sql: string) => unknown };
  const originalPrepare = db.prepare;
  let compatWrites = 0;
  db.prepare = function (sql: string) {
    if (
      /INSERT OR REPLACE INTO key_value \(namespace, key, value\) VALUES \(\?, \?, \?\)/.test(sql)
    ) {
      compatWrites += 1;
    }
    return originalPrepare.call(this, sql);
  };
  const candidates = Array.from({ length: 300 }, (_, i) => `a/bulk-${i}`);
  let hidden: Set<string>;
  try {
    hidden = await applyDefaultHiddenToNewDiscoveredModels("openrouter", new Set(["a/existing"]), [
      "a/existing",
      "a/new-with-flags",
      ...candidates,
    ]);
  } finally {
    db.prepare = originalPrepare;
  }

  assert.equal(compatWrites, 1, "300+ new ids must persist through one compat write");
  assert.equal(hidden.size, 301);
  assert.deepEqual(compatEntry("openrouter", "a/existing"), {
    id: "a/existing",
    normalizeToolCallId: true,
    preserveOpenAIDeveloperRole: false,
    upstreamHeaders: { "X-Team": "core" },
  });
  assert.deepEqual(compatEntry("openrouter", "a/new-with-flags"), {
    id: "a/new-with-flags",
    normalizeToolCallId: true,
    upstreamHeaders: { "X-Route": "edge" },
    isHidden: true,
    defaultHidden: true,
  });
  assert.equal(isHidden("openrouter", "a/bulk-299"), true);
});

test("explicit isHidden on a custom row or compat entry is never overwritten", async () => {
  await enableFor("openrouter");
  await modelsDb.addCustomModel("openrouter", "a/custom-visible");
  await modelsDb.updateCustomModel("openrouter", "a/custom-visible", { isHidden: false });
  modelsDb.mergeModelCompatOverride("openrouter", "a/compat-visible", { isHidden: false });

  // A stale caller snapshot that misses both ids still cannot flip them.
  const hidden = await applyDefaultHiddenToNewDiscoveredModels("openrouter", new Set(), [
    "a/custom-visible",
    "a/compat-visible",
  ]);
  assert.equal(hidden.size, 0);
  assert.equal(isHidden("openrouter", "a/custom-visible"), false);
  assert.equal(compatEntry("openrouter", "a/compat-visible")?.isHidden, false);
});

// ── persistDiscoveredModels ──────────────────────────────────────────────────

test("persistDiscoveredModels: provider A enabled hides new ids; provider B disabled stays visible", async () => {
  const connection = await createConnection("openrouter");
  await seedSynced("openrouter", connection.id, ["vendor/dh-known"]);
  await enableFor("openrouter");

  await persistDiscoveredModels("openrouter", connection.id, [
    { id: "vendor/dh-known" },
    { id: "vendor/dh-fresh" },
  ]);
  await persistDiscoveredModels("groq", "conn-b", [{ id: "groq-dh-fresh" }]);

  assert.equal(isHidden("openrouter", "vendor/dh-fresh"), true);
  assert.equal(isHidden("openrouter", "vendor/dh-known"), false, "forward-only");
  assert.equal(compatEntry("openrouter", "vendor/dh-known"), undefined);
  assert.equal(isHidden("groq", "groq-dh-fresh"), false);
  assert.deepEqual(modelsDb.getModelCompatOverrides("groq"), []);

  const ids = await fetchCatalogIds();
  assert.ok(
    ids.some((id) => id.endsWith("/vendor/dh-known")),
    "known model stays listed"
  );
  assert.ok(!ids.some((id) => id.endsWith("/vendor/dh-fresh")), "hidden model leaves /v1/models");
});

test("persistDiscoveredModels: a second connection never re-hides the first connection's models", async () => {
  await seedSynced("openrouter", "conn-1", ["m/one", "m/two", "m/three"]);
  await enableFor("openrouter");

  await persistDiscoveredModels("openrouter", "conn-2", [
    { id: "m/one" },
    { id: "m/two" },
    { id: "m/four" },
  ]);

  for (const id of ["m/one", "m/two", "m/three"]) {
    assert.equal(isHidden("openrouter", id), false, `${id} was known via connection 1`);
  }
  assert.equal(isHidden("openrouter", "m/four"), true);
});

test("persistDiscoveredModels: an operator unhide survives disappearance and re-discovery", async () => {
  await enableFor("openrouter");
  await persistDiscoveredModels("openrouter", "conn-1", [{ id: "m/flaky" }]);
  assert.equal(isHidden("openrouter", "m/flaky"), true);

  modelsDb.setModelIsHidden("openrouter", "m/flaky", false);
  await persistDiscoveredModels("openrouter", "conn-1", [{ id: "m/other" }]);
  await persistDiscoveredModels("openrouter", "conn-1", [{ id: "m/flaky" }, { id: "m/other" }]);

  assert.equal(isHidden("openrouter", "m/flaky"), false);
  assert.equal(compatEntry("openrouter", "m/flaky")?.isHidden, false);
});

// ── importManagedModels ──────────────────────────────────────────────────────

test("importManagedModels: new ids are hidden before alias sync, known ids keep aliases", async () => {
  await seedSynced("openrouter", "conn-a", ["shared/dh-model-a"]);
  await enableFor("openrouter");

  await importManagedModels({
    providerId: "openrouter",
    connectionId: "conn-b",
    mode: "sync",
    fetchedModels: [{ id: "shared/dh-model-a" }, { id: "shared/dh-model-b" }],
  });

  const aliases = await modelsDb.getModelAliases();
  assert.equal(isHidden("openrouter", "shared/dh-model-b"), true);
  assert.equal(isHidden("openrouter", "shared/dh-model-a"), false);
  assert.equal(aliases["dh-model-a"], "openrouter/shared/dh-model-a");
  assert.equal(aliases["dh-model-b"], undefined, "hidden import must not get a managed alias");
});

test("importManagedModels: disabled compatible provider keeps new models visible and aliased", async () => {
  const providerId = "openai-compatible-chat-dh-disabled";
  await enableFor("openrouter");

  await importManagedModels({
    providerId,
    connectionId: "conn-c",
    mode: "sync",
    fetchedModels: [{ id: "dh-compat-new" }],
  });

  assert.equal(isHidden(providerId, "dh-compat-new"), false);
  const aliases = await modelsDb.getModelAliases();
  assert.ok(Object.values(aliases).some((target) => String(target).endsWith("/dh-compat-new")));
});

test("importManagedModels: an explicit unhide is kept on re-sync", async () => {
  await enableFor("openrouter");
  modelsDb.mergeModelCompatOverride("openrouter", "shared/dh-unhidden", { isHidden: false });

  await importManagedModels({
    providerId: "openrouter",
    connectionId: "conn-a",
    mode: "sync",
    fetchedModels: [{ id: "shared/dh-unhidden" }],
  });

  assert.equal(isHidden("openrouter", "shared/dh-unhidden"), false);
  const aliases = await modelsDb.getModelAliases();
  assert.equal(aliases["dh-unhidden"], "openrouter/shared/dh-unhidden");
});

// ── sync-models route ────────────────────────────────────────────────────────

function syncModelsRequest(connectionId: string) {
  return syncModelsRoute.POST(
    new Request(`http://localhost/api/providers/${connectionId}/sync-models`, {
      method: "POST",
      headers: scheduler.buildModelSyncInternalHeaders(),
    }),
    { params: { id: connectionId } }
  );
}

/** Upstream /models stub; the loopback self-fetch fails so sync-models runs /models in-process. */
function stubUpstream(ids: string[], onUpstream?: () => void) {
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.includes("__readiness_probe__")) return new Response(null, { status: 404 });
    if (url.includes("/api/providers/")) throw new TypeError("fetch failed");
    onUpstream?.();
    return Response.json({ object: "list", data: ids.map((id) => ({ id, object: "model" })) });
  }) as typeof fetch;
}

test("sync-models Volcano Ark console discovery hides only new plan models", async () => {
  const provider = "volcengine-agent-plan";
  const connection = await createConnection(provider, {
    volcConsoleCookie: "csrfToken=abc; AccountId=123",
    volcCsrfToken: "abc",
  });
  await seedSynced(provider, connection.id, ["doubao-seed-known"]);
  await enableFor(provider);

  const mockAgent = new undici.MockAgent();
  mockAgent.disableNetConnect();
  const consolePool = mockAgent.get("https://console.volcengine.com");
  consolePool
    .intercept({ path: (p: string) => p.includes("GetAgentPlanAFPUsage"), method: "POST" })
    .reply(200, { Result: {} });
  consolePool
    .intercept({ path: (p: string) => p.includes("ListAgentPlanLatestModel"), method: "POST" })
    .reply(200, {
      Result: { Data: [{ ModelId: "doubao-seed-known" }, { ModelId: "doubao-seed-new" }] },
    });
  undici.setGlobalDispatcher(mockAgent);

  const response = await syncModelsRequest(connection.id);
  assert.equal(response.status, 200, JSON.stringify(await response.clone().json()));

  assert.equal(isHidden(provider, "doubao-seed-new"), true);
  assert.equal(isHidden(provider, "doubao-seed-known"), false);
});

test("sync-models importFreeModelsOnly leaves no stray hidden flags for discarded paid models", async () => {
  const connection = await createConnection("openrouter", { importFreeModelsOnly: true });
  await enableFor("openrouter");

  stubUpstream(["vendor/dh-gift:free", "vendor/dh-premium"]);

  const response = await syncModelsRequest(connection.id);
  assert.equal(response.status, 200, JSON.stringify(await response.clone().json()));

  assert.equal(isHidden("openrouter", "vendor/dh-gift:free"), true);
  assert.equal(compatEntry("openrouter", "vendor/dh-premium"), undefined);
  const known = await collectKnownModelIdsForProvider("openrouter");
  assert.equal(known.has("vendor/dh-premium"), false);
});

// ── POST /api/provider-models (UI import) ────────────────────────────────────

function postProviderModel(body: Record<string, unknown>) {
  return providerModelsRoute.POST(
    new Request("http://localhost/api/provider-models", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    })
  );
}

test("POST /api/provider-models: imported rows follow the provider default", async () => {
  await enableFor("openrouter");

  const enabled = (await (
    await postProviderModel({ provider: "openrouter", modelId: "ui/new", source: "imported" })
  ).json()) as { model: { isHidden?: boolean } };
  assert.equal(enabled.model.isHidden, true);
  assert.equal(isHidden("openrouter", "ui/new"), true);

  const disabled = (await (
    await postProviderModel({ provider: "groq", modelId: "ui/groq-new", source: "imported" })
  ).json()) as { model: { isHidden?: boolean } };
  assert.equal(disabled.model.isHidden, undefined);
  assert.equal(isHidden("groq", "ui/groq-new"), false);

  const manual = (await (
    await postProviderModel({ provider: "openrouter", modelId: "ui/manual" })
  ).json()) as { model: { isHidden?: boolean } };
  assert.equal(manual.model.isHidden, undefined, "manual adds are operator intent, never hidden");
  assert.equal(isHidden("openrouter", "ui/manual"), false);
});

test("POST /api/provider-models: preceding /models hide and explicit unhide both survive", async () => {
  await enableFor("openrouter");
  await persistDiscoveredModels("openrouter", "conn-1", [{ id: "ui/discovered" }]);
  modelsDb.mergeModelCompatOverride("openrouter", "ui/unhidden", {
    isHidden: false,
    normalizeToolCallId: true,
  });

  const discovered = (await (
    await postProviderModel({
      provider: "openrouter",
      modelId: "ui/discovered",
      source: "imported",
    })
  ).json()) as { model: { isHidden?: boolean } };
  assert.equal(discovered.model.isHidden, true);
  assert.equal(compatEntry("openrouter", "ui/discovered")?.isHidden, true);

  const unhidden = (await (
    await postProviderModel({ provider: "openrouter", modelId: "ui/unhidden", source: "imported" })
  ).json()) as { model: { isHidden?: boolean } };
  assert.equal(unhidden.model.isHidden, undefined);
  assert.deepEqual(compatEntry("openrouter", "ui/unhidden"), {
    id: "ui/unhidden",
    isHidden: false,
    normalizeToolCallId: true,
  });
});

// ── Round 1 review regressions ───────────────────────────────────────────────

test("sync-models: chat-only import leaves no default-hidden flags on discarded non-chat models", async () => {
  const connection = await createConnection("openai");
  await enableFor("openai");
  const specialty = ["dall-e-3", "text-embedding-3-small", "whisper-1", "omni-moderation-latest"];
  const listed = (ids: string[], modelId: string) => ids.some((id) => id.endsWith(`/${modelId}`));
  const before = await fetchCatalogIds();
  for (const modelId of specialty) assert.ok(listed(before, modelId), `${modelId} listed pre-sync`);

  // The in-process /models fetch only reads upstream; sync-models persists after filtering.
  stubUpstream(["gpt-dh-chat-new", ...specialty, "gpt-image-1", "tts-1"]);

  const response = await syncModelsRequest(connection.id);
  assert.equal(response.status, 200, JSON.stringify(await response.clone().json()));

  assert.equal(isHidden("openai", "gpt-dh-chat-new"), true, "new chat model is hidden");
  // gpt-image-1 / dall-e-3 are dropped by the chat import; the embedding/audio/
  // moderation ids are kept as synced rows but are built-in specialty ids, so
  // they are never default-hidden in the first place.
  const synced = toIds(await modelsDb.getSyncedAvailableModels("openai"));
  assert.ok(!synced.includes("gpt-image-1") && !synced.includes("dall-e-3"));
  assert.ok(synced.includes("text-embedding-3-small"));
  for (const modelId of [...specialty, "gpt-image-1", "tts-1"]) {
    assert.equal(compatEntry("openai", modelId), undefined, `no stray compat row for ${modelId}`);
  }
  const after = await fetchCatalogIds();
  for (const modelId of specialty) {
    assert.ok(listed(after, modelId), `static ${modelId} is not retroactively hidden`);
  }
  assert.ok(!listed(after, "gpt-dh-chat-new"));
});

async function getProviderModelsList(provider: string) {
  const response = await providerModelsRoute.GET(
    new Request(`http://localhost/api/provider-models?provider=${provider}`)
  );
  assert.equal(response.status, 200);
  return ((await response.json()) as { models: Array<{ id: string; isHidden?: boolean }> }).models;
}

for (const provider of ["kilocode", "kc"]) {
  test(`POST /api/provider-models (${provider}): hidden import persists isHidden on the row`, async () => {
    await enableFor("kilocode");

    const created = (await (
      await postProviderModel({ provider, modelId: "ui/kc-new", source: "imported" })
    ).json()) as { model: { isHidden?: boolean } };
    assert.equal(created.model.isHidden, true, "response suppresses alias creation");

    const rows = (await modelsDb.getCustomModels(provider)) as Array<Record<string, unknown>>;
    const row = rows.find((model) => model.id === "ui/kc-new");
    assert.equal(row?.isHidden, true, "stored customModels row is hidden");
    const listedRow = (await getProviderModelsList(provider)).find((m) => m.id === "ui/kc-new");
    assert.equal(listedRow?.isHidden, true, "GET /api/provider-models reflects the hide");
    assert.equal(isHidden(provider, "ui/kc-new"), true);
  });
}

test("POST /api/provider-models: an explicit unhide on an existing row is never overwritten", async () => {
  await enableFor("kilocode");
  await modelsDb.addCustomModel("kc", "ui/kc-visible");
  await modelsDb.updateCustomModel("kc", "ui/kc-visible", { isHidden: false });
  modelsDb.mergeModelCompatOverride("kilocode", "ui/kc-visible", { isHidden: true });

  const created = (await (
    await postProviderModel({ provider: "kc", modelId: "ui/kc-visible", source: "imported" })
  ).json()) as { model: { isHidden?: boolean } };
  assert.equal(created.model.isHidden, false);
  assert.equal(isHidden("kc", "ui/kc-visible"), false);
});

test("explicit isHidden:false under the alias or canonical key survives either discovery key", async () => {
  await enableFor("kilocode");
  modelsDb.mergeModelCompatOverride("kc", "k/alias-compat", { isHidden: false });
  modelsDb.mergeModelCompatOverride("kilocode", "k/canonical-compat", { isHidden: false });
  await modelsDb.addCustomModel("kc", "k/alias-custom");
  await modelsDb.updateCustomModel("kc", "k/alias-custom", { isHidden: false });
  const ids = ["k/alias-compat", "k/canonical-compat", "k/alias-custom"];

  for (const discoveryKey of ["kilocode", "kc"]) {
    // A stale baseline that misses every id: only the explicit flags protect them.
    const hidden = await applyDefaultHiddenToNewDiscoveredModels(discoveryKey, new Set(), ids);
    assert.deepEqual([...hidden], [], `nothing hidden via ${discoveryKey}`);
  }
  for (const id of ids) {
    assert.notEqual(compatEntry("kilocode", id)?.isHidden, true, `${id} not hidden canonically`);
  }
  assert.equal(compatEntry("kc", "k/alias-compat")?.isHidden, false);
  assert.equal(isHidden("kc", "k/alias-custom"), false);
});

test("importManagedModels via an alias id hides new models and assigns no managed alias", async () => {
  await enableFor("kilocode");

  await importManagedModels({
    providerId: "kc",
    connectionId: "conn-kc",
    mode: "sync",
    fetchedModels: [{ id: "kc-dh-new" }],
  });

  assert.equal(isHidden("kilocode", "kc-dh-new"), true);
  const aliases = await modelsDb.getModelAliases();
  assert.ok(
    !Object.values(aliases).some((target) => String(target).endsWith("/kc-dh-new")),
    "hidden import must not get a routable managed alias"
  );
});

// ── #15 interaction: self-hosted non-chat discovery ──────────────────────────

test("#15: a default-hidden ollama-local embeddings model stays synced and explicitly routable", async () => {
  const host = "http://127.0.0.1:18436/v1";
  const embedId = "nomic-embed-text-v2:latest";
  const connection = (await providersDb.createProviderConnection({
    provider: "ollama-local",
    authType: "none",
    name: "Ollama default-hidden",
    isActive: true,
    testStatus: "active",
    providerSpecificData: { baseUrl: host },
  })) as { id: string };
  await modelsDb.replaceSyncedAvailableModelsForConnection("ollama-local", connection.id, [
    { id: "gemma4:latest", name: "gemma4:latest", supportedEndpoints: ["chat"] },
  ]);
  await enableFor("ollama-local");

  const capabilities: Record<string, string[]> = {
    "gemma4:latest": ["completion"],
    [embedId]: ["embedding"],
  };
  const embeddingCalls: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.includes("__readiness_probe__")) return new Response(null, { status: 404 });
    // Fail the loopback self-fetch so sync-models runs the real /models route in-process.
    if (url.includes("/api/providers/")) throw new TypeError("fetch failed");
    if (url.endsWith("/v1/models")) {
      return Response.json({ data: Object.keys(capabilities).map((id) => ({ id })) });
    }
    if (url.endsWith("/api/show")) {
      const { model } = JSON.parse(String(init?.body || "{}")) as { model?: string };
      return Response.json({ capabilities: capabilities[model ?? ""] ?? [] });
    }
    if (url.endsWith("/embeddings")) {
      embeddingCalls.push(url);
      return Response.json({
        object: "list",
        data: [{ object: "embedding", embedding: [0.1, 0.2], index: 0 }],
        model: embedId,
        usage: { prompt_tokens: 1, total_tokens: 1 },
      });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  const response = await syncModelsRequest(connection.id);
  assert.equal(response.status, 200, JSON.stringify(await response.clone().json()));

  // Not dropped by the chat filter: the self-hosted import keeps non-chat models.
  const synced = await modelsDb.getSyncedAvailableModelsForConnection(
    "ollama-local",
    connection.id
  );
  const embedRow = synced.find((model) => model.id === embedId);
  assert.deepEqual(embedRow?.supportedEndpoints, ["embeddings"], "embedding model stays synced");
  assert.equal(compatEntry("ollama-local", embedId)?.isHidden, true, "new model is default-hidden");
  assert.equal(isHidden("ollama-local", "gemma4:latest"), false, "known chat model stays visible");
  assert.ok(!(await fetchCatalogIds()).includes(`ollama-local/${embedId}`), "out of /v1/models");

  // Hidden is a listing flag only: the advertising host still serves explicit requests.
  const modelRef = `ollama-local/${embedId}`;
  const inventory = await advertised.loadAdvertisedModelsForSelfHostedConnections(
    [{ provider: "ollama-local" }],
    modelRef
  );
  const advertisedOn = (surface: "chat" | "embeddings") =>
    advertised.isModelAdvertisedForConnectionSurface({
      connection: { id: connection.id },
      providerId: "ollama-local",
      modelId: embedId,
      inventory,
      surface,
    });
  assert.equal(advertisedOn("embeddings"), true);
  assert.equal(advertisedOn("chat"), false);

  const previousRequireApiKey = process.env.REQUIRE_API_KEY;
  process.env.REQUIRE_API_KEY = "false";
  try {
    const embedResponse = await embeddingsRoute.POST(
      new Request("http://localhost/v1/embeddings", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: modelRef, input: "hidden but explicit" }),
      }),
      {}
    );
    assert.equal(embedResponse.status, 200, await embedResponse.clone().text());
  } finally {
    if (previousRequireApiKey === undefined) delete process.env.REQUIRE_API_KEY;
    else process.env.REQUIRE_API_KEY = previousRequireApiKey;
  }
  assert.deepEqual(embeddingCalls, [`${host}/embeddings`]);
});

// ── Round 2 review regressions ───────────────────────────────────────────────

test("P1-1: built-in static chat models and the cache-only Codex merge are never hidden", async () => {
  const openai = await createConnection("openai");
  const codex = await createConnection("codex");
  await enableFor("openai", "codex");

  await persistDiscoveredModels("openai", openai.id, [
    { id: "gpt-4.1" },
    { id: "gpt-dh-chat-new" },
  ]);
  assert.equal(isHidden("openai", "gpt-4.1"), false, "static chat model is already known");
  assert.equal(isHidden("openai", "gpt-dh-chat-new"), true);

  // A non-refresh read merges the static Codex catalog into the cached discovery.
  await seedSynced("codex", codex.id, ["gpt-5.6-sol"]);
  const response = await connectionModelsRoute.GET(
    new Request(`http://localhost/api/providers/${codex.id}/models`),
    { params: { id: codex.id } }
  );
  assert.equal(response.status, 200);
  const merged = toIds(((await response.json()) as { models: unknown[] }).models);
  const staticCodex = merged.filter((id) => id !== "gpt-5.6-sol");
  assert.ok(staticCodex.length > 0, "static Codex models were merged");
  for (const id of staticCodex) assert.equal(isHidden("codex", id), false, `${id} stays visible`);

  const ids = await fetchCatalogIds();
  assert.ok(ids.includes("openai/gpt-4.1"), "static chat model stays in /v1/models");
  assert.ok(!ids.some((id) => id.endsWith("/gpt-dh-chat-new")));
  assert.ok(
    staticCodex.some((modelId) => ids.some((id) => id.endsWith(`/${modelId}`))),
    "static Codex models stay in /v1/models"
  );
});

test("P1-2: concurrent multi-connection discovery keeps every default-hidden flag", async () => {
  await enableFor("openrouter");

  await Promise.all([
    persistDiscoveredModels("openrouter", "conn-a", [{ id: "m/concurrent-a" }]),
    persistDiscoveredModels("openrouter", "conn-b", [{ id: "m/concurrent-b" }]),
  ]);

  for (const id of ["m/concurrent-a", "m/concurrent-b"]) {
    assert.equal(isHidden("openrouter", id), true, `${id} stays hidden`);
    assert.equal(compatEntry("openrouter", id)?.isHidden, true, `${id} compat entry kept`);
  }
});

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

async function postedIsHidden(provider: string, modelId: string) {
  const response = await postProviderModel({ provider, modelId, source: "imported" });
  return ((await response.json()) as { model: { isHidden?: boolean } }).model.isHidden;
}

test("P2-3: alias POST → PATCH unhide → /v1/models round-trip and symmetric POST lookup", async () => {
  await createConnection("kilocode");
  await enableFor("kilocode");

  assert.equal(await postedIsHidden("kc", "alias/rt-demo"), true);
  assert.equal((await patchProviderModel("kc", "alias/rt-demo", false)).status, 200);
  assert.equal(isHidden("kilocode", "alias/rt-demo"), false, "canonical default flag cleared");
  assert.equal(isHidden("kc", "alias/rt-demo"), false);
  const ids = await fetchCatalogIds();
  assert.ok(
    ids.includes("kc/alias/rt-demo") || ids.includes("kilocode/alias/rt-demo"),
    "unhidden alias import is listed in /v1/models"
  );

  // A hide stored only under the alias key is honored by a canonical-key POST.
  await updateSettings({ providerDefaultHiddenModels: {} });
  modelsDb.mergeModelCompatOverride("kc", "alias/kc-only-hidden", { isHidden: true });
  assert.equal(await postedIsHidden("kilocode", "alias/kc-only-hidden"), true);
  assert.equal(isHidden("kilocode", "alias/kc-only-hidden"), true, "persisted on the row");

  // An explicit unhide under the alias key survives a canonical-key POST.
  await enableFor("kilocode");
  modelsDb.mergeModelCompatOverride("kc", "alias/kc-visible", { isHidden: false });
  assert.notEqual(await postedIsHidden("kilocode", "alias/kc-visible"), true);
  assert.equal(isHidden("kilocode", "alias/kc-visible"), false);
});

test("P2-4: bare-tail collision guard and provider-qualified built-in specialty ids", async () => {
  const router = await createConnection("openrouter");
  const openai = await createConnection("openai");
  await seedSynced("openrouter", router.id, ["bare-demo"]);
  await enableFor("openrouter", "openai");

  await persistDiscoveredModels("openrouter", router.id, [
    { id: "bare-demo" },
    { id: "vendor/bare-demo" },
  ]);
  await persistDiscoveredModels("openai", openai.id, [{ id: "openai/text-embedding-3-small" }]);

  assert.equal(isHidden("openrouter", "vendor/bare-demo"), true);
  assert.equal(isHidden("openai", "text-embedding-3-small"), false);
  const ids = await fetchCatalogIds();
  assert.ok(ids.includes("openrouter/bare-demo"), "already-known bare model stays listed");
  assert.ok(!ids.includes("openrouter/vendor/bare-demo"), "new qualified model is hidden");
  assert.ok(ids.includes("openai/text-embedding-3-small"), "built-in embedding stays listed");
});

test("P2-5: a concurrent operator hide survives sync; an all-filtered sync persists nothing", async () => {
  const router = await createConnection("openrouter", { importFreeModelsOnly: true });
  const openai = await createConnection("openai");
  await enableFor("openrouter", "openai");

  stubUpstream(["vendor/dh-paid-a", "vendor/dh-paid-b"]);
  assert.equal((await syncModelsRequest(router.id)).status, 200);
  stubUpstream(["dall-e-3", "gpt-image-1"]);
  assert.equal((await syncModelsRequest(openai.id)).status, 200);
  for (const provider of ["openrouter", "openai"]) {
    assert.deepEqual(await modelsDb.getSyncedAvailableModels(provider), [], `${provider} synced`);
    assert.deepEqual(modelsDb.getModelCompatOverrides(provider), [], `${provider} compat`);
  }

  // Default-hidden off for openai; the operator hides a model while /models is in flight.
  await enableFor("openrouter");
  stubUpstream(["gpt-dh-chat-new", "dall-e-3"], () => {
    modelsDb.setModelIsHidden("openai", "dall-e-3", true);
  });
  assert.equal((await syncModelsRequest(openai.id)).status, 200);
  assert.equal(isHidden("openai", "dall-e-3"), true, "concurrent operator hide survives sync");
  assert.equal(isHidden("openai", "gpt-dh-chat-new"), false);
});

test("P2-6: GET /api/settings pairs its values with the revision of the same snapshot", async () => {
  await updateSettings({ providerDefaultHiddenModels: {} });
  const request = await makeManagementSessionRequest("http://localhost/api/settings");
  const initialRev = await getSettingsRevision();

  const db = core.getDbInstance() as unknown as { prepare: (sql: string) => unknown };
  const originalPrepare = db.prepare;
  let concurrentWrite: Promise<unknown> | undefined;
  let revisionReads = 0;
  db.prepare = function (sql: string) {
    const stack = new Error().stack ?? "";
    if (stack.includes("getSettingsRevision")) revisionReads += 1;
    const isGetSnapshot =
      sql.includes("SELECT key, value FROM key_value WHERE namespace = 'settings'") &&
      !/requireManagementAuth|apiAuth/.test(stack);
    if (isGetSnapshot && !concurrentWrite) {
      // A writer lands between the snapshot read and any follow-up revision read.
      concurrentWrite = Promise.resolve();
      queueMicrotask(() => {
        concurrentWrite = updateSettings({ providerDefaultHiddenModels: { openrouter: true } });
      });
    }
    return originalPrepare.call(this, sql);
  };
  let body: { providerDefaultHiddenModels: unknown; settingsRevision: number };
  try {
    body = (await (await settingsRoute.GET(request)).json()) as typeof body;
  } finally {
    db.prepare = originalPrepare;
  }
  await concurrentWrite;

  assert.deepEqual(body.providerDefaultHiddenModels, {});
  assert.equal(body.settingsRevision, initialRev, "revision of the values actually returned");
  assert.equal(revisionReads, 0, "no separate revision read");

  const stale = await settingsRoute.PATCH(
    await makeManagementSessionRequest("http://localhost/api/settings", {
      method: "PATCH",
      body: { providerDefaultHiddenModels: {}, expectedRevision: body.settingsRevision },
    })
  );
  assert.equal(stale.status, 409);
  assert.equal(
    ((await stale.json()) as { error: { code: string } }).error.code,
    "SETTINGS_REVISION_CONFLICT"
  );
  assert.deepEqual((await getSettings()).providerDefaultHiddenModels, { openrouter: true });
});
