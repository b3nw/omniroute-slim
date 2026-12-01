/**
 * Per-provider "hide newly discovered models by default" — Round 6 surgical
 * closure regression tests covering all 9 remaining Round 5 findings.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-default-hidden-r6-"));
process.env.DATA_DIR = TEST_DATA_DIR;
if (!process.env.API_KEY_SECRET) {
  process.env.API_KEY_SECRET = "test-default-hidden-r6-secret-" + Date.now();
}

const core = await import("../../src/lib/db/core.ts");
const modelsDb = await import("../../src/lib/db/models.ts");
const providersDb = await import("../../src/lib/db/providers.ts");
const apiKeysDb = await import("../../src/lib/db/apiKeys.ts");
const hiddenMatch = await import("../../src/shared/utils/hiddenModelMatch.ts");
const aliasResolver = await import("../../src/lib/modelAliasResolver.ts");
const { importManagedModels } = await import("../../src/lib/providerModels/managedModelImport.ts");
const { syncManagedAvailableModelAliases } =
  await import("../../src/lib/providerModels/managedAvailableModels.ts");
const { isComboModelVisible } = await import("../../open-sse/services/combo/comboVisibility.ts");
const syncModelsRoute = await import("../../src/app/api/providers/[id]/sync-models/route.ts");
const connectionModelsRoute = await import("../../src/app/api/providers/[id]/models/route.ts");
const scheduler = await import("../../src/shared/services/modelSyncScheduler.ts");

const originalFetch = globalThis.fetch;

async function resetStorage() {
  globalThis.fetch = originalFetch;
  aliasResolver.invalidateAliasCache();
  syncModelsRoute.__resetLoopbackReadinessForTests();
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

function seedSynced(providerId: string, connectionId: string, ids: string[]) {
  return modelsDb.replaceSyncedAvailableModelsForConnection(
    providerId,
    connectionId,
    ids.map((id) => ({ id, name: id, source: "imported" }))
  );
}

async function createConnection(provider: string, providerSpecificData = {}, extra = {}) {
  return (await providersDb.createProviderConnection({
    provider,
    authType: "apikey",
    name: `${provider}-${Math.random().toString(16).slice(2, 8)}`,
    apiKey: `sk-test-r6-${Math.random().toString(16).slice(2, 10)}`,
    isActive: true,
    testStatus: "active",
    providerSpecificData,
    ...extra,
  })) as { id: string };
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

async function assertNotAuthoritativeEmpty(connectionId: string, label: string) {
  const res = await fetchConnectionModelsSyncOnly(connectionId);
  const body = (await res.json()) as { source?: string; models?: unknown[] };
  assert.ok(
    !(res.status === 200 && body.source === "api" && (body.models?.length ?? 0) === 0),
    `${label} must not return authoritative api []: ${JSON.stringify(body)}`
  );
}

test("[R6.1 P1] vertex preserves cached models when v1beta/models is empty and partner discovery fails", async () => {
  const vtx = await createConnection(
    "vertex",
    { region: "us-central1" },
    { authType: "oauth", accessToken: "vertex-bearer-r6" }
  );
  await seedSynced("vertex", vtx.id, ["claude-sonnet-4", "gemini-2.5-pro"]);

  for (const partnerResponse of [
    () => new Response("Service Unavailable", { status: 503 }),
    () => Response.json({}),
    () => Response.json({ models: [{ error: "unavailable" }] }),
  ]) {
    stubUpstream((url) =>
      url.includes("/publishers/anthropic/models")
        ? partnerResponse()
        : Response.json({ models: [] })
    );

    await assertNotAuthoritativeEmpty(vtx.id, "vertex partner failure");
    const syncRes = await syncModelsRequest(vtx.id);
    assert.equal(syncRes.status, 502, `expected 502 on partner failure, got ${syncRes.status}`);
    assert.deepEqual(
      toIds(await modelsDb.getSyncedAvailableModelsForConnection("vertex", vtx.id)).sort(),
      ["claude-sonnet-4", "gemini-2.5-pro"]
    );
  }

  // Positive control: both sources return valid empty lists -> authoritative empty
  stubUpstream(() => Response.json({ models: [] }));
  assert.equal((await syncModelsRequest(vtx.id)).status, 200);
  assert.deepEqual(await modelsDb.getSyncedAvailableModelsForConnection("vertex", vtx.id), []);
});

test("[R6.2 P2] vertex and configured gemini reject non-string nextPageToken instead of truncating", async () => {
  const vtx = await createConnection("vertex", { authType: "apikey" });
  await seedSynced("vertex", vtx.id, ["gemini-p1", "gemini-p2"]);
  stubUpstream(() =>
    Response.json({
      models: [{ name: "models/gemini-p1", supportedGenerationMethods: ["generateContent"] }],
      nextPageToken: ["p2"],
    })
  );
  assert.equal((await syncModelsRequest(vtx.id)).status, 502);
  assert.deepEqual(
    toIds(await modelsDb.getSyncedAvailableModelsForConnection("vertex", vtx.id)).sort(),
    ["gemini-p1", "gemini-p2"]
  );

  const gem = await createConnection("gemini");
  await seedSynced("gemini", gem.id, ["gemini-p1", "gemini-p2"]);
  stubUpstream(() =>
    Response.json({
      models: [{ name: "models/gemini-p1", supportedGenerationMethods: ["generateContent"] }],
      nextPageToken: { cursor: "p2" },
    })
  );
  assert.equal((await syncModelsRequest(gem.id)).status, 502);
  assert.deepEqual(
    toIds(await modelsDb.getSyncedAvailableModelsForConnection("gemini", gem.id)).sort(),
    ["gemini-p1", "gemini-p2"]
  );
});

test("[R6.3 P2] configured gemini rejects prefix-only models/ rows and preserves cache", async () => {
  const gem = await createConnection("gemini");
  await seedSynced("gemini", gem.id, ["gemini-keep-1"]);
  stubUpstream(() => Response.json({ models: [null, { name: "models/" }] }));

  await assertNotAuthoritativeEmpty(gem.id, "gemini prefix-only row");
  assert.equal((await syncModelsRequest(gem.id)).status, 502);
  assert.deepEqual(toIds(await modelsDb.getSyncedAvailableModelsForConnection("gemini", gem.id)), [
    "gemini-keep-1",
  ]);
});

test("[R6.4 P2] inner-ai accepts bare top-level model array while rejecting error arrays", async () => {
  const inner = await createConnection("inner-ai");
  await seedSynced("inner-ai", inner.id, ["inner-keep-1"]);

  stubUpstream(() => Response.json([{ llm_model: "inner-bare-1", enable: true }]));
  const fetchRes = await fetchConnectionModelsSyncOnly(inner.id);
  assert.equal(fetchRes.status, 200);
  const fetchBody = (await fetchRes.json()) as { source?: string; models?: Array<{ id: string }> };
  assert.equal(fetchBody.source, "api");
  assert.deepEqual(toIds(fetchBody.models), ["inner-bare-1"]);

  assert.equal((await syncModelsRequest(inner.id)).status, 200);
  assert.deepEqual(
    toIds(await modelsDb.getSyncedAvailableModelsForConnection("inner-ai", inner.id)),
    ["inner-bare-1"]
  );

  // Bare error array must fail closed and preserve cache
  stubUpstream(() => Response.json([{ error: "unavailable" }]));
  await assertNotAuthoritativeEmpty(inner.id, "inner-ai error array");
  assert.equal((await syncModelsRequest(inner.id)).status, 502);
  assert.deepEqual(
    toIds(await modelsDb.getSyncedAvailableModelsForConnection("inner-ai", inner.id)),
    ["inner-bare-1"]
  );
});

test("[R6.5 P2] bedrock rejects malformed inference profiles and invalid modelArn without partial publish", async () => {
  const br = await createConnection("bedrock", { region: "us-east-1" });
  const seeded = ["anthropic.claude-foundation", "us.anthropic.claude-profile"];
  await seedSynced("bedrock", br.id, seeded);

  for (const badProfiles of [{}, { inferenceProfileSummaries: [{ error: "bad" }] }]) {
    stubUpstream((url) =>
      url.includes("/inference-profiles")
        ? Response.json(badProfiles)
        : Response.json({
            modelSummaries: [{ modelId: "anthropic.claude-foundation", modelName: "Claude" }],
          })
    );
    assert.equal(
      (await syncModelsRequest(br.id)).status,
      502,
      `bedrock malformed profiles ${JSON.stringify(badProfiles)} must return 502`
    );
    assert.deepEqual(
      toIds(await modelsDb.getSyncedAvailableModelsForConnection("bedrock", br.id)).sort(),
      seeded
    );
  }

  stubUpstream((url) =>
    url.includes("/inference-profiles")
      ? Response.json({ inferenceProfileSummaries: [{ models: [{ modelArn: "unavailable" }] }] })
      : Response.json({ modelSummaries: [] })
  );
  await assertNotAuthoritativeEmpty(br.id, "bedrock invalid modelArn");
  assert.equal((await syncModelsRequest(br.id)).status, 502);
  assert.deepEqual(
    toIds(await modelsDb.getSyncedAvailableModelsForConnection("bedrock", br.id)).sort(),
    seeded
  );
});

test("[R6.6 P2] modelAliasResolver honors merged cross-key explicit visible and case-insensitive custom hide", async () => {
  modelsDb.mergeModelCompatOverride("kilocode", "vendor/x", {
    isHidden: true,
    defaultHidden: true,
  });
  modelsDb.mergeModelCompatOverride("kc", "vendor/x", { isHidden: false });
  await modelsDb.setModelAlias("alias-kilo-x", "kilocode/vendor/x");
  await modelsDb.setModelAlias("alias-kc-x", "kc/vendor/x");

  modelsDb.mergeModelCompatOverride("kilocode", "vendor/y", { isHidden: true });
  modelsDb.mergeModelCompatOverride("kc", "vendor/y", { isHidden: false });
  await modelsDb.setModelAlias("alias-kilo-y", "kilocode/vendor/y");
  await modelsDb.setModelAlias("alias-kc-y", "kc/vendor/y");

  await modelsDb.addCustomModel("kilocode", "Vendor/Z", "Vendor Z", "manual");
  modelsDb.updateCustomModel("kilocode", "Vendor/Z", { isHidden: true });
  await modelsDb.setModelAlias("alias-kc-z", "kc/vendor/z");

  await modelsDb.addCustomModel("kilocode", "Vendor/W", "Vendor W", "manual");
  modelsDb.updateCustomModel("kilocode", "Vendor/W", { isHidden: false });
  await modelsDb.setModelAlias("alias-kc-w", "kc/vendor/w");

  aliasResolver.invalidateAliasCache();

  assert.equal(
    await aliasResolver.resolveModelAliasWithSeedFallback("alias-kilo-x"),
    "kilocode/vendor/x"
  );
  assert.equal(await aliasResolver.resolveModelAliasWithSeedFallback("alias-kc-x"), "kc/vendor/x");
  assert.equal(
    await aliasResolver.resolveModelAliasWithSeedFallback("alias-kilo-y"),
    "kilocode/vendor/y"
  );
  assert.equal(await aliasResolver.resolveModelAliasWithSeedFallback("alias-kc-y"), "kc/vendor/y");
  assert.equal(await aliasResolver.resolveModelAliasWithSeedFallback("alias-kc-z"), "alias-kc-z");
  assert.equal(await aliasResolver.resolveModelAliasWithSeedFallback("alias-kc-w"), "kc/vendor/w");
});

test("[R6.7 P2] getHiddenModelIdSetAcrossKeysSync & alias sync suppress case-insensitive custom hides in O(keys) reads", async () => {
  const or = await createConnection("openrouter");
  await modelsDb.addCustomModel("openrouter", "Vendor/Custom-Chat", "Custom Chat", "manual");
  modelsDb.updateCustomModel("openrouter", "Vendor/Custom-Chat", { isHidden: true });
  modelsDb.mergeModelCompatOverride("openrouter", "Vendor/Default-Only", {
    isHidden: true,
    defaultHidden: true,
  });

  const hidden = modelsDb.getHiddenModelIdSetAcrossKeysSync(
    ["openrouter", "or"],
    ["vendor/custom-chat", "vendor/visible-chat", "vendor/default-only", "Vendor/Default-Only"]
  );
  assert.equal(hidden.has("vendor/custom-chat"), true, "custom row matches case-insensitively");
  assert.equal(hidden.has("vendor/visible-chat"), false);
  assert.equal(hidden.has("vendor/default-only"), false, "defaultHidden must not be case-folded");
  assert.equal(hidden.has("Vendor/Default-Only"), true);

  await syncManagedAvailableModelAliases("openrouter", [
    "vendor/custom-chat",
    "vendor/visible-chat",
  ]);
  let aliases = await modelsDb.getModelAliases();
  assert.ok(!Object.values(aliases).includes("openrouter/vendor/custom-chat"));
  assert.ok(Object.values(aliases).includes("openrouter/vendor/visible-chat"));

  const extraModels = Array.from({ length: 100 }, (_, i) => ({ id: `vendor/bulk-${i}` }));
  const db = core.getDbInstance() as unknown as { prepare: (sql: string) => unknown };
  const origPrepare = db.prepare;
  let visibilitySelectCount = 0;
  db.prepare = function (sql: string) {
    if (
      sql.includes("SELECT value FROM key_value") &&
      (sql.includes("customModels") || sql.includes("namespace = ? AND key = ?"))
    ) {
      visibilitySelectCount++;
    }
    return origPrepare.call(this, sql);
  };
  try {
    await importManagedModels({
      providerId: "openrouter",
      connectionId: or.id,
      mode: "sync",
      fetchedModels: [{ id: "vendor/custom-chat" }, { id: "vendor/visible-chat" }, ...extraModels],
    });
  } finally {
    db.prepare = origPrepare;
  }

  assert.ok(
    visibilitySelectCount < 25,
    `expected O(keys) reads (<25), got ${visibilitySelectCount}`
  );
  aliases = await modelsDb.getModelAliases();
  assert.ok(!Object.values(aliases).includes("openrouter/vendor/custom-chat"));
  assert.ok(Object.values(aliases).includes("openrouter/vendor/visible-chat"));
});

test("[R6.8 P2] comboVisibility caches merged hidden sets per snapshot without repeated merges", () => {
  const buildSnapshot = (hideOverride: boolean) => {
    const map = new Map<string, Set<string>>([
      [
        "kilocode",
        hiddenMatch.buildHiddenModelSet(
          new Map([
            ["vendor/hidden", true],
            ["vendor/override", true],
          ])
        ),
      ],
      ["kc", hiddenMatch.buildHiddenModelSet(new Map([["vendor/override", hideOverride]]))],
    ]);
    let getCalls = 0;
    const origGet = map.get.bind(map);
    map.get = ((key: string) => {
      getCalls++;
      return origGet(key);
    }) as typeof map.get;
    return { map, getCount: () => getCalls };
  };

  const snap1 = buildSnapshot(false);
  assert.equal(isComboModelVisible("kc/vendor/hidden", null, snap1.map), false);
  assert.equal(isComboModelVisible("kc/vendor/override", null, snap1.map), true);
  for (let i = 0; i < 48; i++) {
    assert.equal(isComboModelVisible(`kc/vendor/visible-${i}`, null, snap1.map), true);
  }
  assert.ok(
    snap1.getCount() <= 4,
    `expected cached merged set across 50 targets, got ${snap1.getCount()} map.get calls`
  );

  const snap2 = buildSnapshot(true);
  assert.equal(isComboModelVisible("kc/vendor/override", null, snap2.map), false);
});
