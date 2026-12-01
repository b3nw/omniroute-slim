/** Round 13/14 final closure regression suite (P1/P2/P3). */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { makeManagementSessionRequest } from "../helpers/managementSession.ts";

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-default-hidden-r13-"));
process.env.DATA_DIR = DIR;
process.env.API_KEY_SECRET ||= "test-default-hidden-r13-secret-" + Date.now();

const core = await import("../../src/lib/db/core.ts");
const settingsDb = await import("../../src/lib/db/settings.ts");
const modelsDb = await import("../../src/lib/db/models.ts");
const compatDb = await import("../../src/lib/db/models/compat.ts");
const providersDb = await import("../../src/lib/db/providers.ts");
const apiKeysDb = await import("../../src/lib/db/apiKeys.ts");
const orCatalog = await import("../../src/lib/catalog/openrouterCatalog.ts");
const { getComboBuilderOptions } = await import("../../src/lib/combos/builderOptions.ts");
const { isComboModelVisible } = await import("../../open-sse/services/combo/comboVisibility.ts");
const { resolveComboTargets } = await import("../../open-sse/services/combo/comboStructure.ts");
const connModelsRoute = await import("../../src/app/api/providers/[id]/models/route.ts");
const settingsRoute = await import("../../src/app/api/settings/route.ts");
const v1Catalog = await import("../../src/app/api/v1/models/catalog.ts");

const origFetch = globalThis.fetch;
const cachePath = () => path.join(DIR, "cache", "openrouter-catalog.json");
const pendingPath = () => path.join(DIR, "cache", "openrouter-pending-seen.json");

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
    apiKey: `sk-r13-${Math.random().toString(16).slice(2, 10)}`,
    isActive: true,
    testStatus: "active",
    providerSpecificData,
  })) as { id: string };

const seedSynced = (provider: string, cid: string, ids: string[]) =>
  modelsDb.replaceSyncedAvailableModelsForConnection(
    provider,
    cid,
    ids.map((id) => ({ id, name: id, source: "imported" }))
  );

const addCustom = async (provider: string, id: string, isHidden: boolean) => {
  await modelsDb.addCustomModel(provider, id, id, "manual");
  await modelsDb.updateCustomModel(provider, id, { isHidden });
};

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

const idsOf = (items: Array<{ id: string }>) => items.map((m) => m.id);
const orJson = (items: Array<string | { id: string; name?: string }>) =>
  Response.json({ data: items.map((x) => (typeof x === "string" ? { id: x, name: x } : x)) });
const writeOrCache = (ids: string[], fetchedAt = new Date().toISOString()) => {
  fs.mkdirSync(path.dirname(cachePath()), { recursive: true });
  const data = ids.map((id) => ({ id, name: id }));
  fs.writeFileSync(cachePath(), JSON.stringify({ fetchedAt, data }));
};

type Prep = ReturnType<typeof core.getDbInstance>["prepare"];
async function withPrep<T>(
  hook: (orig: Prep, sql: string) => ReturnType<Prep>,
  run: () => Promise<T>
) {
  const db = core.getDbInstance();
  const orig = db.prepare.bind(db);
  (db as unknown as { prepare: Prep }).prepare = ((sql: string) => hook(orig, sql)) as Prep;
  try {
    return await run();
  } finally {
    (db as unknown as { prepare: Prep }).prepare = orig;
  }
}

const failKvWrite = (needle: string, onFault?: () => void) => (orig: Prep, sql: string) => {
  const stmt = orig(sql);
  if (!sql.includes("INSERT OR REPLACE INTO key_value")) return stmt;
  const sqlMatches = sql.includes(`'${needle}'`);
  return {
    ...stmt,
    run: (...args: unknown[]) => {
      if (sqlMatches || args[0] === needle) {
        onFault?.();
        throw new Error(`SQLITE_BUSY: ${needle}`);
      }
      return stmt.run(...args);
    },
  } as ReturnType<Prep>;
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

test("[R13.1 P1] readPersistedSettingsKeysSync verifies zero onboarding writes under INITIAL_PASSWORD", async () => {
  writeOrCache(["openrouter/pre-a"]);
  const prevPw = process.env.INITIAL_PASSWORD;
  process.env.INITIAL_PASSWORD = "r13-headless-password";
  try {
    assert.equal((await orCatalog.getOpenRouterCatalog()).fromCache, true);
    assert.deepEqual(
      settingsDb.readPersistedSettingsKeysSync(["setupComplete", "requireLogin"]),
      {}
    );
    assert.deepEqual(settingsDb.readPersistedSettingsKeysSync([]), {});
  } finally {
    if (prevPw === undefined) delete process.env.INITIAL_PASSWORD;
    else process.env.INITIAL_PASSWORD = prevPw;
  }
});

test("[R13.2 P2] resolveComboTargets and comboVisibility separate inferred routing prefixes from explicit providerId", () => {
  const base = ["big-pickle", "vendor-model"];
  const zen = new Map([["opencode-zen", new Set(base)]]);
  const free = new Map([["opencode", new Set([...base, "opencode/vendor-model"])]]);
  const oc = new Map([["oc", new Set([...base, "opencode/vendor-model"])]]);

  const legacy = { name: "legacy-oc", models: ["opencode/big-pickle"] };
  assert.deepEqual(
    [zen, free, oc].map((m) => resolveComboTargets(legacy, null, 4, m).length),
    [0, 1, 1]
  );

  const explicit = {
    name: "explicit-free-oc",
    models: [{ kind: "model", model: "oc/big-pickle", providerId: "opencode" }],
  };
  assert.deepEqual(
    [zen, free, oc].map((m) => resolveComboTargets(explicit, null, 4, m).length),
    [1, 0, 0]
  );

  const visCases: Array<[string, string | null, Map<string, Set<string>>, boolean]> = [
    ["opencode/big-pickle", "opencode", zen, false],
    ["opencode/big-pickle", "opencode", free, true],
    ["opencode/vendor-model", "opencode", zen, false],
    ["opencode/vendor-model", "opencode", free, true],
    ["oc/big-pickle", "opencode", oc, false],
    ["opencode/vendor-model", "oc", oc, false],
    ["vendor-model", "opencode", oc, false],
    ["vendor-model", "opencode", zen, true],
    ["opencode/vendor-model", "opencode-zen", zen, false],
    ["opencode/vendor-model", null, zen, false],
  ];
  for (const [m, p, map, expected] of visCases) {
    assert.equal(isComboModelVisible(m, p, map), expected, `${m} (${p})`);
  }
});

test("[R13.3 P2/P3] OpenRouter retains outgoing IDs across expiry, force refresh, and seen-write failures", async () => {
  const expiredAt = new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString();
  const steadyOnly = () => orJson(["openrouter/steady"]);

  // 3A-1: Expired cache refresh (opt-in OFF) retains outgoing IDs + dedupes incoming
  writeOrCache(["openrouter/outgoing-expired", "openrouter/steady"], expiredAt);
  stubUpstream(() =>
    orJson([
      "openrouter/steady",
      { id: " openrouter/dup-entry ", name: "Dup 1" },
      { id: "openrouter/dup-entry", name: "Dup 2" },
    ])
  );
  const expired = await orCatalog.getOpenRouterCatalog();
  assert.equal(expired.fromCache, false);
  assert.deepEqual(idsOf(expired.data), ["openrouter/steady", "openrouter/dup-entry"]);

  // 3A-2 [P3]: Unseen outgoing-only ID seeded immediately before force refresh
  writeOrCache(["openrouter/steady", "openrouter/force-outgoing-only"]);
  stubUpstream(steadyOnly);
  assert.equal((await orCatalog.refreshOpenRouterCatalog()).ok, true);

  // 3B-1 [P2]: SQLite seen-write failure retains outgoing ID for later pre-opt-in retry
  let seenFaults = 0;
  const failSeen = () => failKvWrite("seenDiscoveredModels", () => (seenFaults += 1));
  writeOrCache(["openrouter/steady", "openrouter/retry-outgoing"]);
  assert.equal((await withPrep(failSeen(), () => orCatalog.refreshOpenRouterCatalog())).ok, true);
  assert.equal(seenFaults, 1);
  assert.equal(fs.existsSync(pendingPath()), true);
  assert.equal((await orCatalog.getOpenRouterCatalog()).fromCache, true);
  assert.equal(fs.existsSync(pendingPath()), false);

  // 3B-2 [P2]: Direct opt-in transition after cache-hit + refresh seen-write failures
  writeOrCache(["openrouter/steady", "openrouter/unrecorded-hit"]);
  const hitErr = await withPrep(failSeen(), () => orCatalog.getOpenRouterCatalog());
  assert.equal(hitErr.fromCache && !hitErr.stale, true);
  assert.deepEqual(idsOf(hitErr.data), ["openrouter/steady", "openrouter/unrecorded-hit"]);
  const refErr = await withPrep(failSeen(), () => orCatalog.refreshOpenRouterCatalog());
  assert.equal(refErr.ok, true);
  assert.deepEqual(idsOf(refErr.data), ["openrouter/steady"]);
  assert.equal(seenFaults, 3);
  assert.equal(fs.existsSync(pendingPath()), true);

  // Enable opt-in: all pre-opt-in outgoing IDs remain visible on return; truly new is hidden
  const optInRes = await patchSettings({ providerDefaultHiddenModels: { openrouter: true } });
  assert.equal(optInRes.status, 200);
  assert.equal(fs.existsSync(pendingPath()), false);
  const returningIds = [
    "openrouter/outgoing-expired",
    "openrouter/dup-entry",
    "openrouter/force-outgoing-only",
    "openrouter/retry-outgoing",
    "openrouter/unrecorded-hit",
  ];
  writeOrCache(["openrouter/steady", ...returningIds, "openrouter/truly-new"]);
  assert.equal((await orCatalog.getOpenRouterCatalog()).fromCache, true);
  for (const id of returningIds) {
    assert.equal(modelsDb.getModelIsHidden("openrouter", id), false, `expected visible: ${id}`);
  }
  assert.equal(modelsDb.getModelIsHidden("openrouter", "openrouter/truly-new"), true);

  // Opt-in ON remains strictly fail-closed when DB write throws
  writeOrCache(["openrouter/steady", "openrouter/fail-closed-new"]);
  const optInHit = await withPrep(failKvWrite("modelCompatOverrides"), () =>
    orCatalog.getOpenRouterCatalog()
  );
  assert.equal(optInHit.stale, true);
  assert.deepEqual(optInHit.data, []);

  stubUpstream(() => orJson(["openrouter/steady", "openrouter/fail-closed-refresh"]));
  const optInRef = await withPrep(failKvWrite("modelCompatOverrides"), () =>
    orCatalog.refreshOpenRouterCatalog()
  );
  assert.equal(optInRef.ok, false);
});

test("[R13.4 P2] all 5 catalog readers share unified 5-step visibility precedence including vendor-slug bridging", async () => {
  const conn = await createConn("kilocode");
  await seedSynced("kilocode", conn.id, [
    "vendor/model",
    "vendor/z",
    "vendor/bridge-b",
    "bridge-q",
    "def-bare",
    "vendor/def-bare",
  ]);
  await addCustom("kilocode", "vendor/Model", false);
  await addCustom("kilocode", "Vendor/Z", true);
  await addCustom("kilocode", "vendor/x", true);
  modelsDb.mergeModelCompatOverride("kc", "vendor/x", { isHidden: false });
  compatDb.writeCompatList("kilocode", [
    { id: "vendor/model", isHidden: true, defaultHidden: true },
    { id: "def-bare", isHidden: true, defaultHidden: true },
    { id: "bridge-b", isHidden: true },
    { id: "vendor/bridge-q", isHidden: true },
  ]);

  const cases: Array<[string, boolean]> = [
    ["vendor/model", false],
    ["vendor/z", true],
    ["vendor/x", false],
    ["vendor/bridge-b", true],
    ["bridge-q", true],
    ["def-bare", true],
    ["vendor/def-bare", false],
  ];

  const checker = modelsDb.createProviderHiddenModelChecker("kilocode");
  const discRes = await getConnModels(conn.id, "excludeHidden=true");
  assert.equal(discRes.status, 200);
  const discIds = new Set(
    idsOf(((await discRes.json()) as { models: Array<{ id: string }> }).models)
  );
  const builderIds = new Set(
    idsOf(
      (await getComboBuilderOptions()).providers.find((p) => p.providerId === "kilocode")?.models ??
        []
    )
  );
  const v1Ids = await fetchV1Ids();

  for (const [id, expected] of cases) {
    assert.equal(modelsDb.getModelIsHidden("kilocode", id), expected, `getModelIsHidden ${id}`);
    assert.equal(checker(id), expected, `checker ${id}`);
    assert.equal(!discIds.has(id), expected, `discovery excludeHidden ${id}`);
    assert.equal(!builderIds.has(id), expected, `builderOptions ${id}`);
    assert.equal(
      !v1Ids.some((e) => e === `kilocode/${id}` || e === `kc/${id}`),
      expected,
      `/v1/models ${id}`
    );
  }
});

test("[R13.5 P3] upstream discovery deduplicates trimmed duplicate IDs with last-row metadata", async () => {
  const conn = await createConn("kilocode", { autoFetchModels: true });
  stubUpstream(() =>
    orJson([
      { id: "vendor/dup", name: "First" },
      { id: " vendor/dup ", name: "Second" },
    ])
  );

  for (const excludeCustom of ["true", "false"]) {
    const res = await getConnModels(conn.id, `refresh=true&excludeCustom=${excludeCustom}`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      source: string;
      models: Array<{ id: string; name?: string }>;
    };
    assert.equal(body.source, "api");
    const matches = body.models.filter((m) => m.id.trim() === "vendor/dup");
    assert.equal(matches.length, 1, `expected 1 row for excludeCustom=${excludeCustom}`);
    assert.equal(matches[0]?.id, "vendor/dup");
    assert.equal(matches[0]?.name, "Second");
  }
});
