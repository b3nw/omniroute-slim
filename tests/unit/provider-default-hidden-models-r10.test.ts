/** Round 10 final closure regression suite (all 4 blocking Codex R9 P2s). */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { makeManagementSessionRequest } from "../helpers/managementSession.ts";

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-default-hidden-r10-"));
process.env.DATA_DIR = DIR;
process.env.API_KEY_SECRET ||= "test-default-hidden-r10-secret-" + Date.now();

const core = await import("../../src/lib/db/core.ts");
const readCache = await import("../../src/lib/db/readCache.ts");
const { updateSettings } = await import("../../src/lib/db/settings.ts");
const modelsDb = await import("../../src/lib/db/models.ts");
const providersDb = await import("../../src/lib/db/providers.ts");
const orCatalog = await import("../../src/lib/catalog/openrouterCatalog.ts");
const { isComboModelVisible } = await import("../../open-sse/services/combo/comboVisibility.ts");
const pmRoute = await import("../../src/app/api/provider-models/route.ts");
const settingsRoute = await import("../../src/app/api/settings/route.ts");
const v1Catalog = await import("../../src/app/api/v1/models/catalog.ts");

const origFetch = globalThis.fetch;
const cachePath = () => path.join(DIR, "cache", "openrouter-catalog.json");

const cleanup = () => {
  globalThis.fetch = origFetch;
  v1Catalog.__resetCatalogBuilderRunsForTest();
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
    apiKey: `sk-r10-${Math.random().toString(16).slice(2, 10)}`,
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

const writeOrCache = (ids: string[], fetchedAt = new Date().toISOString()) => {
  fs.mkdirSync(path.dirname(cachePath()), { recursive: true });
  const data = ids.map((id) => ({ id, name: id }));
  fs.writeFileSync(cachePath(), JSON.stringify({ fetchedAt, data }), "utf8");
};

const readOrCacheIds = (): string[] =>
  (JSON.parse(fs.readFileSync(cachePath(), "utf8")) as { data: Array<{ id: string }> }).data.map(
    (entry) => entry.id
  );

const optInOpenRouterViaSettings = async () => {
  const req = await makeManagementSessionRequest("http://localhost/api/settings", {
    method: "PUT",
    body: { providerDefaultHiddenModels: { openrouter: true } },
  });
  assert.equal((await settingsRoute.PUT(req)).status, 200);
};

type Prep = ReturnType<typeof core.getDbInstance>["prepare"];
async function withPrep<T>(
  hook: (orig: Prep, sql: string, restore: () => void) => ReturnType<Prep>,
  run: () => Promise<T>
): Promise<T> {
  const db = core.getDbInstance();
  const orig = db.prepare.bind(db);
  const restore = () => {
    (db as unknown as { prepare: Prep }).prepare = orig;
  };
  (db as unknown as { prepare: Prep }).prepare = ((sql: string) =>
    hook(orig, sql, restore)) as Prep;
  try {
    return await run();
  } finally {
    restore();
  }
}

const failCompatWriteHook = (orig: Prep, sql: string) => {
  const stmt = orig(sql);
  if (!sql.includes("INSERT OR REPLACE INTO key_value")) return stmt;
  return {
    ...stmt,
    run: (...args: unknown[]) => {
      if (args[0] === "modelCompatOverrides" || sql.includes("'modelCompatOverrides'")) {
        throw new Error("simulated SQLite compat write failure");
      }
      return stmt.run(...args);
    },
  } as typeof stmt;
};

test("[R10.1a P2] OpenRouter failed visibility TX keeps prior disk cache intact and never publishes unhidden fresh IDs", async () => {
  writeOrCache(["pre/a"], "2020-01-01T00:00:00.000Z");
  await optInOpenRouterViaSettings();

  globalThis.fetch = (async () =>
    Response.json({ data: [{ id: "pre/a" }, { id: "fresh/b" }] })) as typeof fetch;

  const res = await withPrep(failCompatWriteHook, () => orCatalog.getOpenRouterCatalog());

  assert.deepEqual(readOrCacheIds(), ["pre/a"], "failed visibility TX must not overwrite cache");
  assert.equal(res.stale, true);
  assert.deepEqual(
    res.data.map((m) => m.id),
    ["pre/a"],
    "failed refresh must fall back to prior safe catalog"
  );
  assert.equal(modelsDb.getModelIsHidden("openrouter", "pre/a"), false);
});

test("[R10.1b P2] OpenRouter fresh cache hit reconciles externally replaced disk cache and fails closed on DB error", async () => {
  writeOrCache(["pre/a"]);
  await optInOpenRouterViaSettings();

  // Externally replace fresh disk cache after opt-in with unseen external/c
  writeOrCache(["pre/a", "external/c"]);
  const reconciled = await orCatalog.getOpenRouterCatalog();
  assert.equal(reconciled.fromCache, true);
  assert.equal(modelsDb.getModelIsHidden("openrouter", "pre/a"), false);
  assert.equal(modelsDb.getModelIsHidden("openrouter", "external/c"), true);
  const compatEntry = modelsDb
    .getModelCompatOverrides("openrouter")
    .find((entry) => entry.id === "external/c");
  assert.deepEqual([compatEntry?.isHidden, compatEntry?.defaultHidden], [true, true]);

  // Fast path: unchanged cache performs zero DB writes and keeps catalogVersion stable
  const versionBefore = readCache.getModelCatalogCacheVersion();
  const secondRead = await orCatalog.getOpenRouterCatalog();
  assert.equal(secondRead.fromCache, true);
  assert.equal(readCache.getModelCatalogCacheVersion(), versionBefore);

  // Replace cache again with unseen external/d and fault-inject DB error -> fail closed
  writeOrCache(["pre/a", "external/c", "external/d"]);
  const failed = await withPrep(failCompatWriteHook, () => orCatalog.getOpenRouterCatalog());
  assert.deepEqual(failed.data, [], "reconciliation failure must fail closed with empty data");
  assert.equal(failed.stale, true);
  assert.equal(failed.fromCache, false);
});

test("[R10.2 P2] /v1/models fails closed with 503 on snapshot retry exhaustion and never caches 503", async () => {
  const conn = await createConn("openrouter");
  await seedSynced("openrouter", conn.id, ["existing/visible-r10"]);
  await updateSettings({ providerDefaultHiddenModels: { openrouter: true } });

  let bumps = 0;
  const conflictRes = await withPrep(
    (orig, sql) => {
      const stmt = orig(sql);
      if (!sql.includes("syncedAvailableModels")) return stmt;
      return {
        ...stmt,
        all: (...args: unknown[]) => {
          bumps += 1;
          readCache.invalidateModelCatalogCache();
          return stmt.all(...args);
        },
      } as typeof stmt;
    },
    () => {
      v1Catalog.__resetCatalogBuilderRunsForTest();
      return v1Catalog.getUnifiedModelsResponse(new Request("http://localhost/api/v1/models"));
    }
  );

  assert.ok(bumps >= 3, `expected >= 3 bumped attempts, saw ${bumps}`);
  assert.equal(conflictRes.status, 503);
  assert.equal(conflictRes.headers.get("retry-after"), "1");
  const conflictBody = (await conflictRes.json()) as {
    error?: { code?: string; type?: string; message?: string };
  };
  assert.equal(conflictBody.error?.code, "catalog_snapshot_conflict");
  assert.equal(conflictBody.error?.type, "server_error");

  // Confirm 503 was NOT stored into catalogCache: next request runs builder and succeeds with 200
  const runsBefore = v1Catalog.__getCatalogBuilderRunsForTest();
  const okRes = await v1Catalog.getUnifiedModelsResponse(
    new Request("http://localhost/api/v1/models")
  );
  assert.equal(okRes.status, 200);
  assert.equal(v1Catalog.__getCatalogBuilderRunsForTest(), runsBefore + 1);
});

test("[R10.3 P2] combo visibility scopes hidden lookup strictly to the selected provider", () => {
  const openaiHidden = new Map<string, Set<string>>([["openai", new Set(["vendor-model"])]]);
  assert.equal(
    isComboModelVisible("openai/vendor-model", "openrouter", openaiHidden),
    true,
    "openai hide must not suppress openrouter target openai/vendor-model"
  );
  assert.equal(isComboModelVisible("openai/vendor-model", "openai", openaiHidden), false);
  assert.equal(isComboModelVisible("openai/vendor-model", null, openaiHidden), false);

  const openrouterHidden = new Map<string, Set<string>>([
    ["openrouter", new Set(["openai/vendor-model"])],
  ]);
  assert.equal(
    isComboModelVisible("openai/vendor-model", "openrouter", openrouterHidden),
    false,
    "openrouter hide on full vendor-qualified ID must still hide openrouter target"
  );

  const kilocodeHidden = new Map<string, Set<string>>([["kilocode", new Set(["vendor-model"])]]);
  assert.equal(
    isComboModelVisible("kilocode/vendor-model", "kc", kilocodeHidden),
    false,
    "alias providerId 'kc' must still share canonical kilocode hides"
  );
  assert.equal(
    isComboModelVisible("kc/vendor-model", "kilocode", kilocodeHidden),
    false,
    "canonical providerId 'kilocode' must still share alias 'kc' prefix"
  );
});

test("[R10.4 P2] concurrent DELETE ?all=true racing PATCH unhide or DELETE resetOverride leaves zero resurrected aliases", async () => {
  const pid = "openai-compatible-r10race";
  await providersDb.createProviderNode({
    id: pid,
    type: "openai-compatible",
    name: "R10 Race Node",
    prefix: "r10race",
    apiType: "chat",
    baseUrl: "https://r10race.example.test/v1",
  });
  const conn = await createConn(pid);

  const interleaveDeleteAll = async (runRoute: () => Promise<Response>) => {
    let triggered = false;
    const res = await withPrep((orig, sql, restore) => {
      const stmt = orig(sql);
      if (triggered || !sql.includes("FROM provider_nodes WHERE id = ?")) return stmt;
      return {
        ...stmt,
        get: (...args: unknown[]) => {
          const row = stmt.get(...args);
          if (!triggered && args[0] === pid) {
            triggered = true;
            restore();
            modelsDb.clearAllProviderModelsAcrossKeysSync([pid], [pid]);
          }
          return row;
        },
      } as typeof stmt;
    }, runRoute);
    assert.equal(triggered, true, "expected DELETE ?all=true race hook to fire");
    assert.equal(res.status, 200);
    const leaked = Object.entries(await modelsDb.getModelAliases()).filter(
      ([, target]) => typeof target === "string" && target.startsWith(`${pid}/`)
    );
    assert.deepEqual(leaked, [], "must not resurrect aliases after DELETE ?all=true");
  };

  // Case A: PATCH unhide racing DELETE ?all=true
  await seedSynced(pid, conn.id, ["alpha-model"]);
  modelsDb.setModelIsHidden(pid, "alpha-model", true);
  await interleaveDeleteAll(() =>
    pmRoute.PATCH(pmReq("PATCH", { isHidden: false }, `provider=${pid}&modelId=alpha-model`))
  );

  // Case B: DELETE ?resetOverride=true racing DELETE ?all=true
  await seedSynced(pid, conn.id, ["beta-model"]);
  await modelsDb.addCustomModel(pid, "beta-model", "Beta Custom", "manual");
  await interleaveDeleteAll(() =>
    pmRoute.DELETE(
      pmReq("DELETE", undefined, `provider=${pid}&model=beta-model&resetOverride=true`)
    )
  );
});
