/** Round 9 final closure regression suite (all 7 blocking Codex R8 P2s). */
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { makeManagementSessionRequest } from "../helpers/managementSession.ts";

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-default-hidden-r9-"));
process.env.DATA_DIR = DIR;
process.env.API_KEY_SECRET ||= "test-default-hidden-r9-secret-" + Date.now();

const core = await import("../../src/lib/db/core.ts");
const { updateSettings } = await import("../../src/lib/db/settings.ts");
const modelsDb = await import("../../src/lib/db/models.ts");
const compatDb = await import("../../src/lib/db/models/compat.ts");
const providersDb = await import("../../src/lib/db/providers.ts");
const orCatalog = await import("../../src/lib/catalog/openrouterCatalog.ts");
const { importManagedModels } = await import("../../src/lib/providerModels/managedModelImport.ts");
const { persistDiscoveredModels } = await import("../../src/lib/providerModels/modelDiscovery.ts");
const { getComboBuilderOptions } = await import("../../src/lib/combos/builderOptions.ts");
const scheduler = await import("../../src/shared/services/modelSyncScheduler.ts");
const pmRoute = await import("../../src/app/api/provider-models/route.ts");
const settingsRoute = await import("../../src/app/api/settings/route.ts");
const connModelsRoute = await import("../../src/app/api/providers/[id]/models/route.ts");
const syncRoute = await import("../../src/app/api/providers/[id]/sync-models/route.ts");
const v1Catalog = await import("../../src/app/api/v1/models/catalog.ts");

const origFetch = globalThis.fetch;
const origPath = process.env.PATH || "";
const cleanup = () => {
  globalThis.fetch = origFetch;
  process.env.PATH = origPath;
  syncRoute.__resetLoopbackReadinessForTests();
  v1Catalog.__resetCatalogBuilderRunsForTest();
  core.resetDbInstance();
  fs.rmSync(DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
};
test.beforeEach(() => {
  cleanup();
  fs.mkdirSync(DIR, { recursive: true });
});
test.after(cleanup);

const enableFor = (...ids: string[]) =>
  updateSettings({ providerDefaultHiddenModels: Object.fromEntries(ids.map((id) => [id, true])) });
const createConn = async (provider: string, extra: Record<string, unknown> = {}) =>
  (await providersDb.createProviderConnection({
    provider,
    authType: "apikey",
    name: `${provider}-${Math.random().toString(16).slice(2, 8)}`,
    apiKey: `sk-r9-${Math.random().toString(16).slice(2, 10)}`,
    isActive: true,
    testStatus: "active",
    providerSpecificData: {},
    ...extra,
  })) as { id: string };
const seedSynced = (p: string, cid: string, ids: string[]) =>
  modelsDb.replaceSyncedAvailableModelsForConnection(
    p,
    cid,
    ids.map((id) => ({ id, name: id, source: "imported" }))
  );
const pmReq = (method: string, body?: unknown, q = "") =>
  new Request(`http://localhost/api/provider-models${q ? `?${q}` : ""}`, {
    method,
    ...(body !== undefined
      ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }
      : {}),
  });
const getConnModels = (id: string) =>
  connModelsRoute.GET(new Request(`http://localhost/api/providers/${id}/models?refresh=true`), {
    params: Promise.resolve({ id }),
  });
const syncReq = (id: string) =>
  syncRoute.POST(
    new Request(`http://localhost/api/providers/${id}/sync-models`, {
      method: "POST",
      headers: scheduler.buildModelSyncInternalHeaders(),
    }),
    { params: { id } }
  );
const stubUpstream = (fn: (url: string) => Response | Promise<Response>) => {
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.includes("__readiness_probe__")) return new Response(null, { status: 404 });
    if (url.includes("/api/providers/")) throw new TypeError("fetch failed");
    return fn(url);
  }) as typeof fetch;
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
const writeOrCache = (ids: string[], fetchedAt = new Date().toISOString()) => {
  const dir = path.join(DIR, "cache");
  fs.mkdirSync(dir, { recursive: true });
  const data = ids.map((id) => ({ id, name: id }));
  fs.writeFileSync(path.join(dir, "openrouter-catalog.json"), JSON.stringify({ fetchedAt, data }));
};

test("[R9.1 P2] deleting last connection preserves imported defaultHidden & explicit hides", async () => {
  const conn1 = await createConn("kilocode");
  await enableFor("kilocode");
  for (const modelId of ["vendor/def-hidden", "vendor/exp-hidden"]) {
    const r = await pmRoute.POST(
      pmReq("POST", { provider: "kilocode", modelId, source: "imported" })
    );
    assert.equal(r.status, 200);
  }
  const p = await pmRoute.PATCH(
    pmReq("PATCH", { isHidden: true }, "provider=kilocode&modelId=vendor%2Fexp-hidden")
  );
  assert.equal(p.status, 200);
  await modelsDb.addCustomModel("kilocode", "vendor/manual-keep", "manual", "manual");
  await providersDb.deleteProviderConnection(conn1.id);
  const cleaned = await modelsDb.cleanupProviderModelsAfterConnectionDelete("kilocode", conn1.id);
  assert.equal(cleaned.remainingConnections, 0);
  assert.deepEqual(cleaned.removedImportedModelIds.sort(), [
    "vendor/def-hidden",
    "vendor/exp-hidden",
  ]);
  const compat = modelsDb.getModelCompatOverrides("kilocode");
  const defE = compat.find((e) => e.id === "vendor/def-hidden");
  const expE = compat.find((e) => e.id === "vendor/exp-hidden");
  assert.deepEqual([defE?.isHidden, defE?.defaultHidden], [true, true]);
  assert.deepEqual([expE?.isHidden, expE?.defaultHidden], [true, undefined]);
  const conn2 = await createConn("kilocode");
  await persistDiscoveredModels("kilocode", conn2.id, [
    { id: "vendor/def-hidden" },
    { id: "vendor/exp-hidden" },
  ]);
  assert.equal(modelsDb.getModelIsHidden("kilocode", "vendor/def-hidden"), true);
  assert.equal(modelsDb.getModelIsHidden("kilocode", "vendor/exp-hidden"), true);
  assert.equal(
    modelsDb.getExplicitHiddenModelsByProvider().get("kilocode")?.has("def-hidden"),
    false
  );
});

test("[R9.2 P2] OpenRouter disk cache refreshes after opt-in default-hide post-opt-in models", async () => {
  const conn = await createConn("openrouter");
  writeOrCache(["pre/optin-a"]);
  const req = await makeManagementSessionRequest("http://localhost/api/settings", {
    method: "PUT",
    body: { providerDefaultHiddenModels: { openrouter: true } },
  });
  assert.equal((await settingsRoute.PUT(req)).status, 200);
  writeOrCache(["pre/optin-a", "post/optin-b"]);
  await importManagedModels({
    providerId: "openrouter",
    connectionId: conn.id,
    mode: "sync",
    fetchedModels: [{ id: "pre/optin-a" }, { id: "post/optin-b" }],
  });
  assert.equal(modelsDb.getModelIsHidden("openrouter", "pre/optin-a"), false);
  assert.equal(modelsDb.getModelIsHidden("openrouter", "post/optin-b"), true);
  const targets = Object.values(await modelsDb.getModelAliases());
  assert.ok(targets.includes("openrouter/pre/optin-a"));
  assert.ok(!targets.includes("openrouter/post/optin-b"));
  writeOrCache(["pre/optin-a", "post/optin-b"], "2020-01-01T00:00:00.000Z");
  globalThis.fetch = (async () =>
    Response.json({
      data: [{ id: "pre/optin-a" }, { id: "post/optin-b" }, { id: "post/refresh-c" }],
    })) as typeof fetch;
  await orCatalog.getOpenRouterCatalog();
  assert.equal(modelsDb.getModelIsHidden("openrouter", "post/refresh-c"), true);
  assert.equal(modelsDb.getModelIsHidden("openrouter", "pre/optin-a"), false);
});

test("[R9.3 P2] /v1/models retries on mid-build catalog version bump and never leaks hidden model", async () => {
  const conn = await createConn("openrouter");
  await seedSynced("openrouter", conn.id, ["existing/visible-r9"]);
  await enableFor("openrouter");
  let injected = false;
  const res = await withPrep(
    (orig, sql, restore) => {
      const stmt = orig(sql);
      if (injected || !sql.includes("syncedAvailableModels")) return stmt;
      return {
        ...stmt,
        all: (...args: unknown[]) => {
          if (!injected) {
            injected = true;
            restore();
            modelsDb.persistSyncedModelsWithDefaultHiddenSync({
              providerId: "openrouter",
              connectionId: conn.id,
              canonicalId: "openrouter",
              providerKeys: ["openrouter", "or"],
              models: [{ id: "existing/visible-r9" }, { id: "race/hidden-r9" }],
              shouldDefaultHide: true,
            });
          }
          return orig(sql).all(...args);
        },
      } as typeof stmt;
    },
    () => {
      v1Catalog.__resetCatalogBuilderRunsForTest();
      return v1Catalog.getUnifiedModelsResponse(new Request("http://localhost/api/v1/models"));
    }
  );
  assert.equal(res.status, 200);
  assert.equal(injected, true);
  const ids = ((await res.json()) as { data: Array<{ id: string }> }).data.map((m) => m.id);
  assert.ok(ids.some((id) => id.endsWith("existing/visible-r9")));
  assert.ok(!ids.some((id) => id.includes("race/hidden-r9")), "hidden model leaked in /v1/models");
});

test("[R9.4 P2] Cursor malformed HTTP 200 JSON tries cursor-agent CLI fallback before failing", async () => {
  const conn = await createConn("cursor", {
    authType: "oauth",
    accessToken: "cursor-r9-token",
    providerSpecificData: { machineId: "mach-r9" },
  });
  await seedSynced("cursor", conn.id, ["stale-cursor-model"]);
  stubUpstream(() => new Response("not-valid-json{", { status: 200 }));
  const binDir = path.join(DIR, "fake-bin");
  fs.mkdirSync(binDir, { recursive: true });
  const agent = path.join(binDir, "cursor-agent");
  const okCli = "#!/bin/sh\nprintf 'Available models\\n\\nclaude-r9-cli - Claude R9 CLI\\n'\n";
  fs.writeFileSync(agent, okCli, { mode: 0o755 });
  process.env.PATH = `${binDir}:${origPath}`;
  const okRes = await getConnModels(conn.id);
  assert.equal(okRes.status, 200);
  const okBody = (await okRes.json()) as { source?: string; models: Array<{ id: string }> };
  assert.equal(okBody.source, "api");
  assert.ok(okBody.models.some((m) => m.id === "claude-r9-cli"));
  fs.writeFileSync(agent, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  assert.equal((await syncReq(conn.id)).status, 502);
  const cached = await modelsDb.getSyncedAvailableModelsForConnection("cursor", conn.id);
  assert.ok(cached.some((m) => m.id === "claude-r9-cli"));
});

test("[R9.5 P2] combo builderOptions batches provider visibility lookups once per provider", async () => {
  const conn = await createConn("kilocode");
  const ids = Array.from({ length: 220 }, (_, i) => `vendor/m-${i}`);
  await seedSynced("kilocode", conn.id, ids);
  compatDb.applyDefaultHiddenCompatOverridesSync({
    canonicalId: "kilocode",
    providerKeys: ["kilocode", "kc"],
    newIds: new Set(ids.slice(0, 100)),
  });
  modelsDb.setModelIsHidden("kilocode", "vendor/m-0", false);
  let queries = 0;
  const opts = await withPrep(
    (orig, sql) => {
      if (sql.includes("modelCompatOverrides")) queries += 1;
      return orig(sql);
    },
    () => getComboBuilderOptions()
  );
  const kilo = opts.providers.find((p) => p.providerId === "kilocode");
  const listed = new Set((kilo?.models ?? []).map((m) => m.id));
  assert.ok(listed.has("vendor/m-0") && listed.has("vendor/m-100"));
  assert.ok(!listed.has("vendor/m-1") && !listed.has("vendor/m-99"));
  assert.ok(queries <= 25, `expected batched visibility queries, got ${queries}`);
});

test("[R9.6 P2] pagination loops reject non-string nextPageToken and pass API tsc with 0 TS2345", async () => {
  const conn = await createConn("gemini");
  let mode: "bad" | "good" = "bad";
  const page = (name: string, tok?: unknown) =>
    Response.json({
      models: [{ name, supportedGenerationMethods: ["generateContent"] }],
      ...(tok !== undefined ? { nextPageToken: tok } : {}),
    });
  stubUpstream((url) =>
    mode === "bad"
      ? page("models/gemini-r9-p1", 12345)
      : url.includes("pageToken=tok-2")
        ? page("models/gemini-r9-p2")
        : page("models/gemini-r9-p1", "tok-2")
  );
  assert.equal((await syncReq(conn.id)).status, 502);
  mode = "good";
  const okRes = await getConnModels(conn.id);
  assert.equal(okRes.status, 200);
  const okIds = ((await okRes.json()) as { models: Array<{ id: string }> }).models.map((m) => m.id);
  assert.ok(okIds.includes("gemini-r9-p1") && okIds.includes("gemini-r9-p2"));
  const tscBin = path.resolve(process.cwd(), "node_modules/typescript/bin/tsc");
  const args = [tscBin, "-p", "tsconfig.typecheck-api.json", "--noEmit"];
  const tsc = spawnSync(process.execPath, args, { encoding: "utf8" });
  const errs = `${tsc.stdout || ""}\n${tsc.stderr || ""}`
    .split("\n")
    .filter(
      (l) => l.includes("[id]/models/route.ts") && l.includes("TS2345") && l.includes("'unknown'")
    );
  assert.deepEqual(errs, []);
});

test("[R9.7 P2] DELETE ?all=true racing with importManagedModels leaves zero resurrected aliases", async () => {
  const pid = "openai-compatible-r9race";
  await providersDb.createProviderNode({
    id: pid,
    type: "openai-compatible",
    name: "R9 Race Node",
    prefix: "r9race",
    apiType: "chat",
    baseUrl: "https://r9race.example.test/v1",
  });
  const conn = await createConn(pid);
  const runImport = () =>
    importManagedModels({
      providerId: pid,
      connectionId: conn.id,
      mode: "sync",
      fetchedModels: [{ id: "alpha-model", name: "Alpha" }],
    });
  await runImport();
  await enableFor(pid);
  let triggered = false;
  await withPrep((orig, sql, restore) => {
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
  }, runImport);
  assert.equal(triggered, true);
  const leaked = Object.entries(await modelsDb.getModelAliases()).filter(
    ([, t]) => typeof t === "string" && t.startsWith(`${pid}/`)
  );
  assert.deepEqual(leaked, [], "import must not resurrect aliases after DELETE ?all=true");
  assert.equal(modelsDb.getModelIsHidden(pid, "alpha-model"), true);
  const delRes = await pmRoute.DELETE(pmReq("DELETE", undefined, `provider=${pid}&all=true`));
  assert.equal(delRes.status, 200);
  assert.deepEqual(compatDb.readSeenModelIdsForKey(pid), []);
  const standalone = modelsDb.syncManagedModelAliasesSync({
    storagePrefix: pid,
    displayPrefix: "r9race",
    storageKeys: [pid],
    targetModelIds: ["alpha-model"],
    pruneMissing: true,
    requireLiveInventoryForKeys: [pid],
  });
  assert.deepEqual(standalone.assignedAliases, []);
});
