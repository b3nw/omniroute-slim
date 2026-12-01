/**
 * Per-provider "hide newly discovered models by default" — Round 5 (Step 4.7 R2)
 * regression tests covering all 13 Round 4 review & closure findings:
 *  - Class 1.1: Derived bare-tail rebuild in mergeHiddenModelSets (no orphaned tail bleed)
 *  - Class 1.2: POST /api/provider-models cross-key dedupe + single-TX rollback on compat fault
 *  - Class 1.3: Runtime compat getters & PUT compatOnly cross-key parity (kc <-> kilocode)
 *  - Class 2.1: Compatible-node provider_nodes.prefix alias targets recognized as known
 *  - Class 2.2: Legacy imported custom rows captured BEFORE prune + single-TX rollback
 *  - Class 2.3: O(N) single-pass visibility lookup during importManagedModels & alias sync
 *  - Class 3.1-3.2: Row-level [{ error: "..." }] & raw-list/pagination guards across all branches
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-default-hidden-r5-"));
process.env.DATA_DIR = TEST_DATA_DIR;
if (!process.env.API_KEY_SECRET) {
  process.env.API_KEY_SECRET = "test-default-hidden-r5-secret-" + Date.now();
}

const core = await import("../../src/lib/db/core.ts");
const { updateSettings } = await import("../../src/lib/db/settings.ts");
const modelsDb = await import("../../src/lib/db/models.ts");
const videoUrlDb = await import("../../src/lib/db/models/modelPreserveVideoUrl.ts");
const providersDb = await import("../../src/lib/db/providers.ts");
const apiKeysDb = await import("../../src/lib/db/apiKeys.ts");
const hiddenMatch = await import("../../src/shared/utils/hiddenModelMatch.ts");
const { persistDiscoveredModels } = await import("../../src/lib/providerModels/modelDiscovery.ts");
const { importManagedModels } = await import("../../src/lib/providerModels/managedModelImport.ts");
const cursorAvail = await import("../../src/lib/providerModels/cursorAvailableModels.ts");
const zedAuth = await import("../../open-sse/shared/zedAuth.ts");
const syncModelsRoute = await import("../../src/app/api/providers/[id]/sync-models/route.ts");
const providerModelsRoute = await import("../../src/app/api/provider-models/route.ts");
const connectionModelsRoute = await import("../../src/app/api/providers/[id]/models/route.ts");
const scheduler = await import("../../src/shared/services/modelSyncScheduler.ts");
const v1ModelsCatalog = await import("../../src/app/api/v1/models/catalog.ts");
const virtualFactory = await import("../../open-sse/services/autoCombo/virtualFactory.ts");

const originalFetch = globalThis.fetch;

async function resetStorage() {
  globalThis.fetch = originalFetch;
  zedAuth.clearZedCaches();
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
  zedAuth.clearZedCaches();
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

async function createConnection(provider: string, providerSpecificData = {}, extra = {}) {
  return (await providersDb.createProviderConnection({
    provider,
    authType: "apikey",
    name: `${provider}-${Math.random().toString(16).slice(2, 8)}`,
    apiKey: `sk-test-r5-${Math.random().toString(16).slice(2, 10)}`,
    isActive: true,
    testStatus: "active",
    providerSpecificData,
    ...extra,
  })) as { id: string };
}

async function createCompatibleNode(kind: "openai" | "anthropic", prefix: string) {
  const suffix = Math.random().toString(16).slice(2, 10);
  const provider =
    kind === "openai"
      ? `openai-compatible-chat-r5-${suffix}-0000-4000-8000-000000000000`
      : `anthropic-compatible-r5-${suffix}`;
  const endpoints = {
    baseUrl: "https://proxy.example.com",
    chatPath: kind === "openai" ? "/v1/chat/completions" : "/v1/messages",
    modelsPath: "/v1/models",
  };
  await providersDb.createProviderNode({
    id: provider,
    type: `${kind}-compatible`,
    name: `R5 ${kind} ${prefix}`,
    prefix,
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

function postProviderModel(body: Record<string, unknown>) {
  return providerModelsRoute.POST(
    new Request("http://localhost/api/provider-models", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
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

function installCompatWriteFaultTrigger() {
  const db = core.getDbInstance();
  db.exec(`
    CREATE TEMP TRIGGER r5_fail_compat_insert
    BEFORE INSERT ON key_value
    WHEN NEW.namespace = 'modelCompatOverrides'
    BEGIN
      SELECT RAISE(ABORT, 'injected compat write failure');
    END;
    CREATE TEMP TRIGGER r5_fail_compat_update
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
    DROP TRIGGER IF EXISTS r5_fail_compat_insert;
    DROP TRIGGER IF EXISTS r5_fail_compat_update;
  `);
}

// ── Class 1.1: Derived bare-tail bleed in mergeHiddenModelSets ───────────────

test("[Class 1.1] mergeHiddenModelSets rebuilds derived tails after merging visibility flags", async () => {
  const kiloSet = hiddenMatch.buildHiddenModelSet(
    new Map([
      ["vendor/shared-x", true],
      ["vendor/only-hidden", true],
    ])
  );
  const kcSet = hiddenMatch.buildHiddenModelSet(new Map([["vendor/shared-x", false]]));
  const merged = hiddenMatch.mergeHiddenModelSets([kiloSet, kcSet]);

  assert.equal(hiddenMatch.isHiddenModelMatch(merged, "vendor/shared-x"), false);
  assert.equal(
    hiddenMatch.isHiddenModelMatch(merged, "other/shared-x"),
    false,
    "overridden vendor/shared-x must NOT leave orphaned tail shared-x hiding other/shared-x"
  );
  assert.equal(hiddenMatch.isHiddenModelMatch(merged, "vendor/only-hidden"), true);

  // End-to-end verification in /v1/models and virtualFactory
  const kc = await createConnection("kc");
  await seedSynced("kc", kc.id, ["vendor/shared-x", "other/shared-x", "vendor/only-hidden"]);
  modelsDb.mergeModelCompatOverride("kilocode", "vendor/shared-x", { isHidden: true });
  modelsDb.mergeModelCompatOverride("kilocode", "vendor/only-hidden", { isHidden: true });
  modelsDb.mergeModelCompatOverride("kc", "vendor/shared-x", { isHidden: false });

  const catalogIds = await fetchCatalogIds();
  assert.ok(
    catalogIds.some((id) => id.endsWith("/other/shared-x")),
    "other/shared-x in /v1/models"
  );
  assert.ok(
    catalogIds.some((id) => id.endsWith("/vendor/shared-x")),
    "vendor/shared-x in /v1/models"
  );
  assert.ok(!catalogIds.some((id) => id.endsWith("/vendor/only-hidden")), "only-hidden excluded");

  const prepared = await virtualFactory.prepareVirtualAutoComboInputs({}, true);
  const kcModels = prepared.regularCandidates
    .filter((c) => c.provider === "kc" || c.provider === "kilocode")
    .map((c) => c.model);
  assert.ok(
    kcModels.includes("other/shared-x"),
    `other/shared-x in auto pool: ${JSON.stringify(kcModels)}`
  );
  assert.ok(
    kcModels.includes("vendor/shared-x"),
    `vendor/shared-x in auto pool: ${JSON.stringify(kcModels)}`
  );
  assert.ok(!kcModels.includes("vendor/only-hidden"), "vendor/only-hidden excluded from auto pool");
});

// ── Class 1.2: POST /api/provider-models cross-key dedupe & single-TX rollback ─

test("[Class 1.2] POST deduplicates across storage keys and rolls back imported row on compat fault", async () => {
  await modelsDb.addCustomModel("kc", "vendor/dedupe-me", "Original KC Name", "manual");

  const dupRes = await postProviderModel({
    provider: "kilocode",
    modelId: "vendor/dedupe-me",
    modelName: "Duplicate Kilo Name",
    source: "manual",
  });
  assert.equal(dupRes.status, 200);
  const dupBody = (await dupRes.json()) as { model: { name?: string } };
  assert.equal(dupBody.model.name, "Original KC Name");
  assert.deepEqual(
    toIds(await modelsDb.getCustomModels("kilocode")),
    [],
    "must not insert duplicate custom row under canonical kilocode when kc already has it"
  );

  // Atomic rollback for source: "imported" when compat write fails
  await enableFor("openrouter");
  installCompatWriteFaultTrigger();
  let faultStatus = 0;
  try {
    const res = await postProviderModel({
      provider: "openrouter",
      modelId: "vendor/atomic-import",
      modelName: "Atomic Import",
      source: "imported",
    });
    faultStatus = res.status;
  } finally {
    dropCompatWriteFaultTrigger();
  }
  assert.equal(faultStatus, 500, "compat write fault must fail POST with 500");
  assert.deepEqual(
    toIds(await modelsDb.getCustomModels("openrouter")),
    [],
    "failed compat write must roll back customModels insert atomically"
  );

  // Clean retry sees model as newly discovered and default-hides it
  const retryRes = await postProviderModel({
    provider: "openrouter",
    modelId: "vendor/atomic-import",
    modelName: "Atomic Import",
    source: "imported",
  });
  assert.equal(retryRes.status, 200);
  const retryBody = (await retryRes.json()) as {
    model: { isHidden?: boolean; defaultHidden?: boolean };
  };
  assert.equal(retryBody.model.isHidden, true);
  assert.equal(retryBody.model.defaultHidden, true);
  assert.equal(compatEntry("openrouter", "vendor/atomic-import")?.defaultHidden, true);
});

// ── Class 1.3: Runtime compat getters & PUT compatOnly cross-key parity ──────

test("[Class 1.3] runtime compat getters and PUT compatOnly honor kc <-> kilocode parity", async () => {
  // Seed compat under alias key "kc"
  modelsDb.mergeModelCompatOverride("kc", "vendor/compat-rt", {
    normalizeToolCallId: true,
    preserveOpenAIDeveloperRole: false,
    preserveVideoUrl: true,
    upstreamHeaders: { "X-Compat-Test": "from-kc" },
  });

  // Runtime getters queried under canonical "kilocode" must read "kc" compat
  assert.equal(modelsDb.getModelNormalizeToolCallId("kilocode", "vendor/compat-rt"), true);
  assert.equal(modelsDb.getModelPreserveOpenAIDeveloperRole("kilocode", "vendor/compat-rt"), false);
  assert.deepEqual(modelsDb.getModelUpstreamExtraHeaders("kilocode", "vendor/compat-rt"), {
    "X-Compat-Test": "from-kc",
  });
  assert.equal(videoUrlDb.getModelPreserveVideoUrl("kilocode", "vendor/compat-rt"), true);

  // Custom row without upstreamHeaders still falls through to compat overrides across keys
  await modelsDb.addCustomModel("kilocode", "vendor/compat-rt", "Compat RT", "manual");
  assert.deepEqual(modelsDb.getModelUpstreamExtraHeaders("kilocode", "vendor/compat-rt"), {
    "X-Compat-Test": "from-kc",
  });

  // PUT compatOnly with alias "kc" syncs update so canonical "kilocode" compat & runtime reads agree
  modelsDb.mergeModelCompatOverride("kc", "vendor/put-sync", { normalizeToolCallId: false });
  const putRes = await putProviderModel({
    provider: "kc",
    modelId: "vendor/put-sync",
    normalizeToolCallId: true,
    preserveOpenAIDeveloperRole: true,
    upstreamHeaders: { "X-Sync": "yes" },
  });
  assert.equal(putRes.status, 200);
  assert.equal(modelsDb.getModelNormalizeToolCallId("kilocode", "vendor/put-sync"), true);
  assert.equal(modelsDb.getModelPreserveOpenAIDeveloperRole("kilocode", "vendor/put-sync"), true);
  assert.deepEqual(modelsDb.getModelUpstreamExtraHeaders("kilocode", "vendor/put-sync"), {
    "X-Sync": "yes",
  });
  assert.equal(compatEntry("kilocode", "vendor/put-sync")?.normalizeToolCallId, true);

  // getHiddenModelSetForProvider honors cross-key explicit visible override
  modelsDb.mergeModelCompatOverride("kilocode", "vendor/hidden-pair", { isHidden: true });
  modelsDb.mergeModelCompatOverride("kc", "vendor/hidden-pair", { isHidden: false });
  assert.equal(
    hiddenMatch.isHiddenModelMatch(
      modelsDb.getHiddenModelSetForProvider("kc"),
      "vendor/hidden-pair"
    ),
    false
  );
  assert.equal(
    hiddenMatch.isHiddenModelMatch(
      modelsDb.getHiddenModelSetForProvider("kilocode"),
      "vendor/hidden-pair"
    ),
    false
  );
});

// ── Class 2.1: Compatible-node public prefix alias known-ID scan ─────────────

test("[Class 2.1] compatible-node public prefix alias targets stay visible; non-owning node does not exempt", async () => {
  // Deterministic node IDs so ownerNode (openai-compatible) wins "corp-llm" over loserNode (anthropic-compatible)
  const ownerNode = await createCompatibleNode("openai", "corp-llm");
  const loserNode = await createCompatibleNode("anthropic", "corp-llm");

  await modelsDb.setModelAlias("corp-alias", "corp-llm/model-a");
  await modelsDb.setModelAlias("corp-nested", "corp-llm/vendor/model-b");
  await enableFor(ownerNode.provider, loserNode.provider);

  await persistDiscoveredModels(ownerNode.provider, ownerNode.connectionId, [
    { id: "model-a" },
    { id: "vendor/model-b" },
    { id: "brand-new" },
  ]);
  assert.equal(modelsDb.getModelIsHidden(ownerNode.provider, "model-a"), false);
  assert.equal(modelsDb.getModelIsHidden(ownerNode.provider, "vendor/model-b"), false);
  assert.equal(modelsDb.getModelIsHidden(ownerNode.provider, "brand-new"), true);

  const catalogIds = await fetchCatalogIds();
  assert.ok(
    catalogIds.includes(`${ownerNode.provider}/model-a`) || catalogIds.includes("corp-llm/model-a"),
    "aliased model-a must stay visible in /v1/models"
  );
  assert.ok(
    !catalogIds.includes(`${ownerNode.provider}/brand-new`),
    "brand-new must be hidden in /v1/models"
  );

  // Non-owning node sharing the same prefix must NOT treat corp-llm/model-a as known
  await persistDiscoveredModels(loserNode.provider, loserNode.connectionId, [{ id: "model-a" }]);
  assert.equal(
    modelsDb.getModelIsHidden(loserNode.provider, "model-a"),
    true,
    "non-owning compatible node must not inherit another node's prefix aliases"
  );
});

// ── Class 2.2 & 2.3: Legacy imported known-ID capture, atomic rollback, O(N) ─

test("[Class 2.2 + 2.3] importManagedModels preserves legacy imported visibility, rolls back atomically, and filters in O(N)", async () => {
  const conn = await createConnection("openrouter");
  await modelsDb.addCustomModel("openrouter", "legacy-imported", "Legacy Imported", "imported");
  await enableFor("openrouter");

  // 1. Compat-write fault during importManagedModels must roll back prune so legacy-imported is NOT stranded
  installCompatWriteFaultTrigger();
  try {
    await assert.rejects(
      () =>
        importManagedModels({
          providerId: "openrouter",
          connectionId: conn.id,
          mode: "sync",
          fetchedModels: [{ id: "legacy-imported" }, { id: "truly-new" }],
        }),
      /injected compat write failure/
    );
  } finally {
    dropCompatWriteFaultTrigger();
  }
  assert.ok(
    toIds(await modelsDb.getCustomModels("openrouter")).includes("legacy-imported"),
    "failed import must roll back legacy imported custom-row prune"
  );

  // 2. Clean import captures legacy-imported BEFORE pruning -> stays visible; truly-new default-hidden
  await importManagedModels({
    providerId: "openrouter",
    connectionId: conn.id,
    mode: "sync",
    fetchedModels: [{ id: "legacy-imported" }, { id: "truly-new" }],
  });
  assert.equal(modelsDb.getModelIsHidden("openrouter", "legacy-imported"), false);
  assert.equal(modelsDb.getModelIsHidden("openrouter", "truly-new"), true);
  assert.equal(compatEntry("openrouter", "truly-new")?.defaultHidden, true);

  // 3. O(N) visibility lookup: importing 250 new hidden models must NOT run per-model DB reads
  const bulkModels = Array.from({ length: 250 }, (_, i) => ({ id: `bulk/model-${i}` }));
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
      connectionId: conn.id,
      mode: "sync",
      fetchedModels: [{ id: "legacy-imported" }, ...bulkModels],
    });
  } finally {
    db.prepare = origPrepare;
  }
  assert.ok(
    visibilitySelectCount < 40,
    `expected O(keys) visibility DB reads (<40), got ${visibilitySelectCount} for 250 models`
  );
});

// ── Class 3.1: [{ error: "unavailable" }] non-empty malformed row rejection ──

async function assertMalformedPreservesCache(
  provider: string,
  connectionId: string,
  seedId: string,
  malformedResponse: () => Response
) {
  await seedSynced(provider, connectionId, [seedId]);
  if (provider === "openrouter" || provider.includes("-compatible")) {
    await modelsDb.setModelAlias(`keep-${seedId}`, `${provider}/${seedId}`);
  }
  stubUpstream(malformedResponse);

  const fetchOnlyRes = await fetchConnectionModelsSyncOnly(connectionId);
  const fetchOnlyBody = (await fetchOnlyRes.json()) as { source?: string; models?: unknown[] };
  assert.ok(
    !(
      fetchOnlyRes.status === 200 &&
      fetchOnlyBody.source === "api" &&
      (fetchOnlyBody.models?.length ?? 0) === 0
    ),
    `${provider} must not coerce malformed payload to authoritative api []: ${JSON.stringify(fetchOnlyBody)}`
  );

  const syncRes = await syncModelsRequest(connectionId);
  assert.equal(
    syncRes.status,
    502,
    `${provider} sync-models must fail with 502 on malformed rows, got ${syncRes.status}`
  );
  assert.deepEqual(
    toIds(await modelsDb.getSyncedAvailableModelsForConnection(provider, connectionId)),
    [seedId],
    `${provider} must preserve cached syncedAvailableModels`
  );
  if (provider === "openrouter" || provider.includes("-compatible")) {
    assert.ok(
      Object.values(await modelsDb.getModelAliases()).includes(`${provider}/${seedId}`),
      `${provider} must preserve managed modelAliases`
    );
  }
}

test("[Class 3.1] [{ error: 'unavailable' }] rejected across OpenRouter, compatible, and named providers", async () => {
  const errItem = { error: "catalog temporarily unavailable" };

  // OpenRouter, Groq
  for (const provider of ["openrouter", "groq"] as const) {
    const conn = await createConnection(provider);
    await assertMalformedPreservesCache(provider, conn.id, `keep-${provider}`, () =>
      Response.json({ data: [errItem] })
    );
  }

  // OpenAI-compatible & Anthropic-compatible
  const oaiCompat = await createCompatibleNode("openai", "r5oai");
  await assertMalformedPreservesCache(oaiCompat.provider, oaiCompat.connectionId, "keep-oai", () =>
    Response.json({ data: [errItem] })
  );
  const antCompat = await createCompatibleNode("anthropic", "r5ant");
  await assertMalformedPreservesCache(antCompat.provider, antCompat.connectionId, "keep-ant", () =>
    Response.json({ data: [errItem] })
  );

  // DataRobot, SAP, Azure OpenAI, GLM, Inner-AI
  const dr = await createConnection("datarobot");
  await assertMalformedPreservesCache("datarobot", dr.id, "keep-dr", () =>
    Response.json({ data: [errItem] })
  );

  const sap = await createConnection("sap", { baseUrl: "https://sap.example.com" });
  await assertMalformedPreservesCache("sap", sap.id, "keep-sap", () =>
    Response.json({ resources: [errItem] })
  );

  const az = await createConnection("azure-openai", { baseUrl: "https://az.openai.azure.com" });
  await assertMalformedPreservesCache("azure-openai", az.id, "keep-az", () =>
    Response.json({ data: [errItem] })
  );

  const glm = await createConnection("glm");
  await assertMalformedPreservesCache("glm", glm.id, "keep-glm", () =>
    Response.json({ data: [errItem] })
  );

  const inner = await createConnection("inner-ai");
  await assertMalformedPreservesCache("inner-ai", inner.id, "keep-inner", () =>
    Response.json({ ai_models: [errItem] })
  );

  // Cursor AvailableModels: non-empty malformed rows must throw UPSTREAM_INVALID_RESPONSE BEFORE adding auto*
  await assert.rejects(
    () =>
      cursorAvail.fetchCursorAvailableModels({
        accessToken: "cursor-tok",
        machineId: "mach-1",
        fetchImpl: async () => Response.json({ models: [errItem] }),
      }),
    (err: unknown) =>
      err instanceof Error && (err as { code?: string }).code === "UPSTREAM_INVALID_RESPONSE"
  );
});

// ── Class 3.2: Bedrock, PromptQL, Zed, Vertex pagination, Cloudflare ─────────

test("[Class 3.2] bedrock, promptql, zed-hosted, vertex page-2, and cloudflare-ai reject malformed shapes", async () => {
  // Bedrock: HTTP 200 {} on both endpoints
  const br = await createConnection("bedrock", { region: "us-east-1" });
  await assertMalformedPreservesCache("bedrock", br.id, "keep-bedrock", () => Response.json({}));

  // PromptQL: HTTP 200 {} and { data: {} }
  const pql = await createConnection("promptql");
  await assertMalformedPreservesCache("promptql", pql.id, "keep-pql-1", () => Response.json({}));
  await assertMalformedPreservesCache("promptql", pql.id, "keep-pql-2", () =>
    Response.json({ data: {} })
  );

  // Zed Hosted: HTTP 200 { models: "bad" } rejected AND does NOT poison modelCache
  const zed = await createConnection(
    "zed-hosted",
    { userId: 4242, organizationId: "org-personal" },
    { authType: "oauth", accessToken: "zed-tok" }
  );
  await seedSynced("zed-hosted", zed.id, ["keep-zed"]);
  let zedMode: "bad" | "good" = "bad";
  stubUpstream((url) => {
    if (url.includes("/client/llm_tokens")) {
      return Response.json({ token: "llm-jwt-1" });
    }
    if (zedMode === "bad") {
      return Response.json({ models: "bad" });
    }
    return Response.json({
      models: [{ id: "zed-live-1", display_name: "Zed Live 1", provider: "anthropic" }],
    });
  });
  assert.equal((await syncModelsRequest(zed.id)).status, 502);
  assert.deepEqual(
    toIds(await modelsDb.getSyncedAvailableModelsForConnection("zed-hosted", zed.id)),
    ["keep-zed"]
  );
  // Subsequent valid fetch must NOT hit a poisoned empty cache entry
  zedMode = "good";
  const zedGoodRes = await fetchConnectionModelsSyncOnly(zed.id);
  assert.equal(zedGoodRes.status, 200);
  const zedGoodBody = (await zedGoodRes.json()) as {
    source?: string;
    models?: Array<{ id: string }>;
  };
  assert.equal(zedGoodBody.source, "api");
  assert.deepEqual(toIds(zedGoodBody.models), ["zed-live-1"]);

  // Vertex: page 1 valid + page 2 {} (and { models: [{ error: "bad" }] }) must reject instead of truncating!
  const vtx = await createConnection("vertex", { authType: "apikey" });
  await seedSynced("vertex", vtx.id, ["gemini-p1", "gemini-p2"]);
  for (const page2Payload of [{}, { models: [{ error: "bad" }] }] as const) {
    stubUpstream((url) => {
      if (url.includes("pageToken=p2")) return Response.json(page2Payload);
      return Response.json({
        models: [{ name: "models/gemini-p1", supportedGenerationMethods: ["generateContent"] }],
        nextPageToken: "p2",
      });
    });
    const vtxSync = await syncModelsRequest(vtx.id);
    assert.equal(
      vtxSync.status,
      502,
      `vertex page-2 ${JSON.stringify(page2Payload)} must fail with 502, not truncate`
    );
    assert.deepEqual(
      toIds(await modelsDb.getSyncedAvailableModelsForConnection("vertex", vtx.id)).sort(),
      ["gemini-p1", "gemini-p2"]
    );
  }

  // Cloudflare AI: top-level array [...] has no `result` field -> rejected!
  const cf = await createConnection("cloudflare-ai", { accountId: "cf-acct-1" });
  await assertMalformedPreservesCache("cloudflare-ai", cf.id, "@cf/keep/model", () =>
    Response.json([{ name: "@cf/meta/llama-3" }])
  );
});

// ── Positive controls: intentional domain filters & genuine empty lists ──────

test("[Class 3 Controls] perplexity domain filter, cursor empty list, and openrouter empty list preserve contracts", async () => {
  // Perplexity: valid raw ID filtered out by Sonar filter -> authoritative api []
  const pplx = await createConnection("perplexity");
  stubUpstream(() => Response.json({ data: [{ id: "llama-3" }] }));
  const pplxRes = await fetchConnectionModelsSyncOnly(pplx.id);
  assert.equal(pplxRes.status, 200);
  const pplxBody = (await pplxRes.json()) as { source?: string; models?: unknown[] };
  assert.equal(pplxBody.source, "api");
  assert.deepEqual(pplxBody.models, []);

  // Cursor: genuine { models: [] } still returns the 4 synthetic auto* entries
  assert.deepEqual(
    cursorAvail.normalizeCursorAvailableModelsPayload({ models: [] }).map((m) => m.id),
    ["auto", "auto-cost", "auto-balance", "auto-intelligence"]
  );

  // OpenRouter: genuine { data: [] } returns authoritative api [] and clears cache on sync
  const or = await createConnection("openrouter");
  await seedSynced("openrouter", or.id, ["vendor/old-one"]);
  stubUpstream(() => Response.json({ data: [] }));
  const orSync = await syncModelsRequest(or.id);
  assert.equal(orSync.status, 200);
  assert.deepEqual(await modelsDb.getSyncedAvailableModelsForConnection("openrouter", or.id), []);
});
