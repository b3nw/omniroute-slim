/**
 * #18320 — "Import only free models" must not leave paid rows in the synced catalog.
 *
 * sync-models reads `/api/providers/{id}/models?refresh=true&excludeCustom=true`,
 * and direct `/models` discovery caches every upstream model for the connection.
 * When free-only sync finds zero qualifying models, paid/unqualified upstream rows
 * must never stay persisted in `syncedAvailableModels` (checked via connection,
 * provider, and by-connection readers) across both `mode=import` (`merge`) and
 * default `mode=sync` — while direct `/models?refresh=true` discovery keeps
 * caching paid rows with `isFree: false`.
 *
 * The self-fetch is forced to fail so the route falls back to the real in-process
 * `/models` handler, exercising the same discovery + caching path as production.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-sync-free-only-18320-"));
process.env.DATA_DIR = TEST_DATA_DIR;
if (!process.env.API_KEY_SECRET) {
  process.env.API_KEY_SECRET = "test-sync-free-only-secret-" + Date.now();
}

const core = await import("../../src/lib/db/core.ts");
const apiKeysDb = await import("../../src/lib/db/apiKeys.ts");
const providersDb = await import("../../src/lib/db/providers.ts");
const modelsDb = await import("../../src/lib/db/models.ts");
const syncModelsRoute = await import("../../src/app/api/providers/[id]/sync-models/route.ts");
const modelsRoute = await import("../../src/app/api/providers/[id]/models/route.ts");
const { buildModelSyncInternalHeaders } =
  await import("../../src/shared/services/modelSyncScheduler.ts");

const PROVIDER = "openai-compatible-free18320";
const BASE_URL = "https://free-only.example.test/v1";
const originalFetch = globalThis.fetch;

const PAID = { id: "paid-a", pricing: { prompt: "0.000001", completion: "0.000002" } };
const UNPRICED = { id: "unpriced-b" };
const FREE = { id: "free-c:free" };

async function resetStorage() {
  globalThis.fetch = originalFetch;
  syncModelsRoute.__resetLoopbackReadinessForTests();
  core.resetDbInstance();
  apiKeysDb.resetApiKeyState();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  fs.mkdirSync(TEST_DATA_DIR, { recursive: true });
}

async function seedConnection(importFreeModelsOnly: boolean) {
  const suffix = Math.random().toString(16).slice(2, 8);
  return providersDb.createProviderConnection({
    provider: PROVIDER,
    authType: "apikey",
    name: `free-only-${suffix}`,
    apiKey: `test-key-${suffix}`,
    isActive: true,
    providerSpecificData: {
      prefix: "fo",
      apiType: "chat",
      baseUrl: BASE_URL,
      importFreeModelsOnly,
    },
  });
}

/** Self-fetch fails, so the in-process `/models` route runs against this upstream. */
function mockUpstream(models: unknown[]) {
  globalThis.fetch = async (url) => {
    const urlString = String(url);
    if (urlString.includes("__readiness_probe__")) return new Response(null, { status: 404 });
    if (urlString.includes("/models?refresh=true&excludeCustom=true")) {
      throw new Error("fetch failed");
    }
    assert.equal(urlString, `${BASE_URL}/models`);
    return Response.json({ data: models });
  };
}

async function syncConnection(connectionId: string, mode: "import" | "sync" = "import") {
  const query = mode === "import" ? "?mode=import" : "";
  const response = await syncModelsRoute.POST(
    new Request(`http://localhost/api/providers/${connectionId}/sync-models${query}`, {
      method: "POST",
      headers: buildModelSyncInternalHeaders(),
    }),
    { params: Promise.resolve({ id: connectionId }) }
  );
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

async function syncedIds(connectionId: string) {
  const rows = await modelsDb.getSyncedAvailableModelsForConnection(PROVIDER, connectionId);
  return rows.map((row) => row.id).sort();
}

test.beforeEach(resetStorage);

test.after(async () => {
  await new Promise((resolve) => setTimeout(resolve, 20));
  globalThis.fetch = originalFetch;
  core.resetDbInstance();
  apiKeysDb.resetApiKeyState();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test("#18320 free-only import mode with no qualifying model leaves no paid rows cached", async () => {
  const connection = await seedConnection(true);
  // A stale row from an earlier sync must not survive either.
  await modelsDb.replaceSyncedAvailableModelsForConnection(PROVIDER, connection.id, [
    { id: "stale-old", name: "Stale" },
  ]);
  mockUpstream([PAID, UNPRICED]);

  const { status, body } = await syncConnection(connection.id, "import");

  assert.equal(status, 200);
  assert.equal(body.ok, true);
  assert.equal(body.mode, "merge");
  assert.equal(body.freeFilterEmpty, true);
  assert.deepEqual(body.importedModels, []);
  assert.equal(body.syncedModels, 0);
  assert.deepEqual(body.modelChanges, { added: 0, removed: 1, updated: 0, total: 1 });
  assert.deepEqual(await syncedIds(connection.id), []);
  assert.deepEqual(await modelsDb.getSyncedAvailableModels(PROVIDER), []);
  assert.deepEqual(await modelsDb.getSyncedAvailableModelsByConnection(PROVIDER), {});
});

test("#18320 free-only sync mode clears empty connection without disturbing sibling connections", async () => {
  const freeOnlyConn = await seedConnection(true);
  const siblingConn = await seedConnection(false);
  assert.notEqual(freeOnlyConn.id, siblingConn.id);
  await modelsDb.replaceSyncedAvailableModelsForConnection(PROVIDER, freeOnlyConn.id, [
    { id: "stale-old", name: "Stale" },
  ]);
  await modelsDb.replaceSyncedAvailableModelsForConnection(PROVIDER, siblingConn.id, [
    { id: "sibling-model", name: "Sibling" },
  ]);
  await modelsDb.setModelAlias("stale-old", `${PROVIDER}/stale-old`);
  await modelsDb.setModelAlias("sibling-model", `${PROVIDER}/sibling-model`);
  mockUpstream([PAID, UNPRICED]);

  const { status, body } = await syncConnection(freeOnlyConn.id, "sync");

  assert.equal(status, 200);
  assert.equal(body.ok, true);
  assert.equal(body.mode, "sync");
  assert.equal(body.freeFilterEmpty, true);
  assert.deepEqual(body.importedModels, []);
  assert.equal(body.syncedModels, 0);
  assert.deepEqual(body.modelChanges, { added: 0, removed: 1, updated: 0, total: 1 });
  assert.deepEqual(await syncedIds(freeOnlyConn.id), []);
  assert.deepEqual(await syncedIds(siblingConn.id), ["sibling-model"]);

  const byConnection = await modelsDb.getSyncedAvailableModelsByConnection(PROVIDER);
  assert.equal(freeOnlyConn.id in byConnection, false);
  assert.deepEqual(
    byConnection[siblingConn.id]?.map((row) => row.id),
    ["sibling-model"]
  );

  const aliases = await modelsDb.getModelAliases();
  assert.equal(aliases["stale-old"], undefined);
  assert.equal(aliases["sibling-model"], `${PROVIDER}/sibling-model`);
});

test("#18320 free-only sync keeps only the qualifying free rows", async () => {
  const connection = await seedConnection(true);
  mockUpstream([PAID, UNPRICED, FREE]);

  const { status, body } = await syncConnection(connection.id, "import");

  assert.equal(status, 200);
  assert.equal(body.freeFilterEmpty, false);
  assert.deepEqual(await syncedIds(connection.id), ["free-c:free"]);
  const byConnection = await modelsDb.getSyncedAvailableModelsByConnection(PROVIDER);
  assert.deepEqual(
    byConnection[connection.id]?.map((row) => row.id),
    ["free-c:free"]
  );
});

test("#18320 without free-only, sync still caches every upstream row", async () => {
  const connection = await seedConnection(false);
  mockUpstream([PAID, UNPRICED]);

  const { status, body } = await syncConnection(connection.id, "import");

  assert.equal(status, 200);
  assert.equal(body.freeFilterEmpty, false);
  assert.deepEqual(await syncedIds(connection.id), ["paid-a", "unpriced-b"]);
});

test("#18320 direct /models refresh still caches paid rows for discovery", async () => {
  const connection = await seedConnection(true);
  mockUpstream([PAID, UNPRICED]);

  const response = await modelsRoute.GET(
    new Request(`http://localhost/api/providers/${connection.id}/models?refresh=true`, {
      headers: buildModelSyncInternalHeaders(),
    }),
    { params: Promise.resolve({ id: connection.id }) }
  );

  assert.equal(response.status, 200);
  const cached = await modelsDb.getSyncedAvailableModelsForConnection(PROVIDER, connection.id);
  assert.deepEqual(cached.map((row) => row.id).sort(), ["paid-a", "unpriced-b"]);
  assert.equal(cached.find((row) => row.id === "paid-a")?.isFree, false);
});
