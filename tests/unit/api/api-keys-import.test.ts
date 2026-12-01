import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import Ajv2020, { type AnySchemaObject } from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { load } from "js-yaml";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "key-import-route-"));
Object.assign(process.env, {
  DATA_DIR: dataDir,
  JWT_SECRET: "synthetic-import-jwt-secret-long",
  API_KEY_SECRET: "synthetic-import-api-key-secret",
  OMNIROUTE_DISABLE_REDIS_AUTH_CACHE: "1",
  DISABLE_SQLITE_AUTO_BACKUP: "true",
  INITIAL_PASSWORD: "synthetic-import-password",
  CLOUD_URL: "http://cloud.example.invalid",
  OMNIROUTE_CLOUD_SYNC_SECRETS: "true",
});
delete process.env.OMNIROUTE_API_KEY;
delete process.env.ROUTER_API_KEY;
const core = await import("../../../src/lib/db/core.ts");
const keys = await import("../../../src/lib/db/apiKeys.ts");
const settings = await import("../../../src/lib/db/settings.ts");
const tokens = await import("../../../src/lib/db/accessTokens.ts");
const models = await import("../../../src/app/api/v1/models/route.ts");
const route = await import("../../../src/app/api/keys/import/route.ts");
let admin: string;
let manager: string;
const originalFetch = globalThis.fetch;
const openapi = load(
  fs.readFileSync(new URL("../../../docs/openapi.yaml", import.meta.url), "utf8")
) as {
  components: { schemas: { ImportedApiKey: AnySchemaObject } };
};
const validateResponse = addFormats(new Ajv2020({ allowUnionTypes: true })).compile(
  openapi.components.schemas.ImportedApiKey
);

function secret() {
  return `sk-${randomUUID().replaceAll("-", "")}`;
}
function sha256(value: string) {
  return createHash("sha256").update(value).digest("hex");
}
function row(id: string) {
  return core.getDbInstance().prepare("SELECT * FROM api_keys WHERE id = ?").get(id);
}
function request(body: unknown, credential: string | null = admin) {
  return new Request("http://localhost/api/keys/import", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(credential ? { authorization: `Bearer ${credential}` } : {}),
    },
    body: JSON.stringify(body),
  });
}
async function send(body: unknown, credential: string | null = admin) {
  return route.POST(request(body, credential));
}
async function modelStatus(key: string) {
  return (
    await models.GET(
      new Request("http://localhost/v1/models", {
        headers: { authorization: `Bearer ${key}` },
      })
    )
  ).status;
}

test.before(async () => {
  globalThis.fetch = async () => {
    throw new Error("Outbound network forbidden in import tests");
  };
  await settings.updateSettings({
    requireLogin: true,
    requireAuthForModels: true,
    cloudEnabled: false,
  });
  admin = tokens.createAccessToken({ name: "synthetic-import-admin", scope: "admin" }).secret;
  manager = (await keys.createApiKey("synthetic-manager", "synthetic-machine", ["manage"])).key;
});
test.after(() => {
  globalThis.fetch = originalFetch;
  keys.resetApiKeyState();
  core.resetDbInstance();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test("admin imports caller secret with complete policy; real models handler authenticates", async () => {
  const id = randomUUID();
  const key = secret();
  const body = {
    id,
    key,
    name: "imported",
    allowedModels: [" openai/gpt-4o "],
    allowedCombos: [],
    allowedConnections: [randomUUID()],
    scopes: ["mcp:connect", "mcp:connect"],
    noLog: true,
    allowUsageCommand: true,
    usageLimitEnabled: true,
    dailyUsageLimitUsd: "2.5",
    weeklyUsageLimitUsd: 10,
    chaosModeEnabled: true,
    expiresAt: "2099-01-01T00:00:00.000Z",
  };
  const response = await send(body);
  assert.equal(response.status, 201, await response.clone().text());
  const value = await response.json();
  assert.equal(validateResponse(value), true, JSON.stringify(validateResponse.errors));
  assert.equal(value.id, id);
  assert.equal(value.name, body.name);
  assert.notEqual(value.key, key);
  assert.equal(JSON.stringify(value).includes(key), false);
  assert.equal(JSON.stringify(value).includes(sha256(key)), false);
  assert.equal("keyHash" in value || "key_hash" in value || "machineId" in value, false);
  assert.deepEqual(value.scopes, ["mcp:connect", "self:usage"]);
  assert.equal(value.modelAccessMode, "restricted");
  assert.deepEqual(value.allowedModels, ["openai/gpt-4o"]);
  assert.deepEqual(value.allowedCombos, []);
  assert.deepEqual(value.allowedConnections, body.allowedConnections);
  for (const field of ["noLog", "allowUsageCommand", "usageLimitEnabled", "chaosModeEnabled"]) {
    assert.equal(value[field], true, field);
  }
  assert.equal(value.dailyUsageLimitUsd, 2.5);
  assert.equal(value.weeklyUsageLimitUsd, 10);
  assert.equal(value.expiresAt, body.expiresAt);
  const stored = row(id) as Record<string, unknown>;
  // Stored exactly like keys minted by createApiKey (same column layout and lookup hash).
  assert.equal(stored.key, key);
  assert.equal(stored.key_hash, sha256(key));
  assert.equal(stored.key_prefix, key.slice(0, 12));
  assert.equal(await modelStatus(key), 200);
  assert.equal(await modelStatus(secret()), 401);
});

test("manage API key imports with generated UUID, create defaults, and zero/null limit semantics", async () => {
  const response = await send(
    {
      key: secret(),
      name: "defaults",
      dailyUsageLimitUsd: 0,
      weeklyUsageLimitUsd: null,
      isActive: false,
    },
    manager
  );
  assert.equal(response.status, 201);
  const value = await response.json();
  assert.match(value.id, /^[0-9a-f-]{36}$/);
  assert.equal(value.isActive, true, "isActive is not a create-schema input");
  assert.deepEqual(value.allowedCombos, ["combo/*"]);
  assert.deepEqual(value.allowedModels, []);
  assert.deepEqual(value.scopes, ["self:usage"]);
  assert.equal(value.modelAccessMode, "all");
  assert.equal(value.dailyUsageLimitUsd, null);
  assert.equal(value.weeklyUsageLimitUsd, null);
});

test("same id/hash retry is 200 without any row mutation, including disabled/expired policy", async () => {
  const id = randomUUID();
  const key = secret();
  assert.equal((await send({ id, key, name: "original", noLog: true })).status, 201);
  await keys.updateApiKeyPermissions(id, {
    isActive: false,
    expiresAt: "2000-01-01T00:00:00.000Z",
  });
  const before = row(id);
  const response = await send({
    id,
    key,
    name: "overwrite",
    noLog: false,
    scopes: ["admin"],
    allowedModels: ["other/model"],
    dailyUsageLimitUsd: 123,
  });
  assert.equal(response.status, 200);
  const value = await response.json();
  assert.deepEqual(row(id), before);
  assert.equal(value.name, "original");
  assert.equal(value.noLog, true);
  assert.equal(value.isActive, false);
  assert.equal(value.expiresAt, "2000-01-01T00:00:00.000Z");
  assert.deepEqual(value.allowedModels, []);
  assert.deepEqual(value.scopes, ["self:usage"]);
  assert.equal(await modelStatus(key), 401);
});

test("expired imported key is rejected independently of active flag", async () => {
  const key = secret();
  assert.equal(
    (await send({ key, name: "expired", expiresAt: "2000-01-01T00:00:00.000Z" })).status,
    201
  );
  assert.equal(await modelStatus(key), 401);
});

test("all three conflicts are 409, never leak other id, and never rekey or mutate", async () => {
  const id = randomUUID();
  const key = secret();
  await send({ id, key, name: "conflict-source" });
  const before = row(id);
  for (const payload of [{ id, key: secret() }, { id: randomUUID(), key }, { key }]) {
    const response = await send({ ...payload, name: "conflict" });
    assert.equal(response.status, 409);
    const text = await response.text();
    assert.equal(text.includes(id) || text.includes(key) || text.includes(sha256(key)), false);
    assert.deepEqual(row(id), before);
  }
});

test("missing, inference-only, read/write oma tokens cannot import; admin and manage can", async () => {
  const inference = (await keys.createApiKey("inference", "synthetic-machine")).key;
  for (const [credential, status] of [
    [null, 401],
    [inference, 403],
    [tokens.createAccessToken({ name: "reader", scope: "read" }).secret, 403],
    [tokens.createAccessToken({ name: "writer", scope: "write" }).secret, 403],
  ] as const) {
    assert.equal((await send({ key: secret(), name: "denied" }, credential)).status, status);
  }
});

test("open-mode inference import stays open; management mint/retry needs real credential", async () => {
  await settings.updateSettings({ requireLogin: false });
  try {
    assert.equal((await send({ key: secret(), name: "open" }, null)).status, 201);
    assert.equal(
      (await send({ key: secret(), name: "no-mint", scopes: ["manage"] }, null)).status,
      401
    );
    const id = randomUUID();
    const key = secret();
    assert.equal((await send({ id, key, name: "managed", scopes: ["manage"] })).status, 201);
    const before = row(id);
    assert.equal((await send({ id, key, name: "retry", scopes: [] }, null)).status, 401);
    assert.deepEqual(row(id), before);
  } finally {
    await settings.updateSettings({ requireLogin: true });
  }
});

test("configured env credentials cannot be imported or shadowed", async () => {
  for (const variable of ["OMNIROUTE_API_KEY", "ROUTER_API_KEY"]) {
    const key = secret();
    process.env[variable] = key;
    try {
      assert.equal((await send({ key, name: "collision" })).status, 409);
    } finally {
      delete process.env[variable];
    }
  }
});

for (const length of [32, 256]) {
  test(`ASCII key boundary ${length} accepted without machine/CRC checks`, async () => {
    assert.equal(
      (await send({ key: `sk-${"A_-9".repeat(64)}`.slice(0, length), name: "boundary" })).status,
      201
    );
  });
}
const invalid = [
  { key: `sk-${"x".repeat(28)}` },
  { key: `sk-${"x".repeat(254)}` },
  { key: `SK-${"x".repeat(32)}` },
  { key: `sk-${"x".repeat(32)} ` },
  { key: `sk-${"x".repeat(32)}\n` },
  { key: `sk-${"x".repeat(32)}é` },
  { key: `sk-${"x".repeat(32)}+` },
  { key: null },
  { id: "not-uuid" },
  { name: "" },
  { name: "n".repeat(201) },
  { dailyUsageLimitUsd: -1 },
  { weeklyUsageLimitUsd: "bad" },
  { noLog: "yes" },
  { expiresAt: "tomorrow" },
  { scopes: ["lease:exclusive"] },
  { modelAccessMode: "all", allowedModels: ["model"] },
  { scopes: [" "] },
  { scopes: ["x".repeat(65)] },
  { scopes: Array(33).fill("x") },
  { allowedConnections: [] },
  { allowedConnections: ["bad"] },
  { allowedModels: Array(1001).fill("m") },
  { allowedCombos: Array(501).fill("c") },
];
invalid.forEach((overrides, index) => {
  test(`invalid schema case ${index} is 400 with no insert`, async () => {
    const before = keys.getApiKeysCount();
    assert.equal((await send({ key: secret(), name: "invalid", ...overrides })).status, 400);
    assert.equal(keys.getApiKeysCount(), before);
  });
});

test("malformed JSON is 400 and cannot leak details", async () => {
  const response = await route.POST(
    new Request("http://localhost/api/keys/import", {
      method: "POST",
      headers: { authorization: `Bearer ${admin}` },
      body: "{broken",
    })
  );
  assert.equal(response.status, 400);
  assert.equal((await response.text()).includes("SyntaxError"), false);
});

test("maximum create-policy boundaries and exclusive-lease refinement are preserved", async () => {
  const response = await send({
    key: secret(),
    name: "n".repeat(200),
    scopes: ["lease:exclusive", ...Array.from({ length: 31 }, (_, i) => `scope:${i}`)],
    allowedConnections: Array.from({ length: 100 }, () => randomUUID()),
    allowedModels: Array(1000).fill("model"),
    allowedCombos: Array(500).fill("c".repeat(200)),
  });
  assert.equal(response.status, 201, await response.clone().text());
  const value = await response.json();
  assert.equal(value.scopes.length, 33, "self:usage is added after validating the input limit");
  assert.equal(value.allowedConnections.length, 100);
  assert.equal(value.allowedModels.length, 1000);
  assert.equal(value.allowedCombos.length, 500);
});

test("route storage failures are sanitized and leave no partially configured key", async () => {
  const id = randomUUID();
  const key = secret();
  const db = core.getDbInstance();
  db.exec(`CREATE TRIGGER import_route_failure AFTER INSERT ON api_keys
    WHEN NEW.name = 'route-rollback' BEGIN SELECT RAISE(FAIL, 'synthetic private SQL detail'); END`);
  try {
    const response = await send({ id, key, name: "route-rollback", noLog: true });
    assert.equal(response.status, 500);
    const text = await response.text();
    assert.equal(
      text.includes(key) || text.includes("private SQL") || text.includes("stack"),
      false
    );
    assert.equal(row(id), undefined);
  } finally {
    db.exec("DROP TRIGGER import_route_failure");
  }
});

test("retry readback never rewrites unrelated legacy rows, even after resetting key state", async () => {
  const id = randomUUID();
  const key = secret();
  await send({ id, key, name: "retry-readonly" });
  const legacyId = randomUUID();
  core
    .getDbInstance()
    .prepare("INSERT INTO api_keys (id, name, key, machine_id, created_at) VALUES (?, ?, ?, ?, ?)")
    .run(legacyId, "legacy-readonly", secret(), "synthetic-machine", "2020-01-01");
  const before = row(legacyId);
  keys.resetApiKeyState();
  assert.equal((await send({ id, key, name: "ignored" })).status, 200);
  assert.deepEqual(row(legacyId), before);
});

test("import cloud sync is fire-and-forget and retries do not schedule it", async () => {
  await settings.updateSettings({ cloudEnabled: true });
  let calls = 0;
  const saved = globalThis.fetch;
  globalThis.fetch = () => {
    calls++;
    return new Promise<Response>(() => {});
  };
  const id = randomUUID();
  const key = secret();
  try {
    const response = await Promise.race([
      send({ id, key, name: "cloud-nohang" }),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("import hung")), 2000)),
    ]);
    assert.equal(response.status, 201);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.ok(calls > 0);
    const before = calls;
    assert.equal((await send({ id, key, name: "ignored" })).status, 200);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(calls, before);
  } finally {
    globalThis.fetch = saved;
    await settings.updateSettings({ cloudEnabled: false });
  }
});

test("settings, connections, combos and sessions are unchanged", async () => {
  const providers = await import("../../../src/lib/db/providers.ts");
  const combos = await import("../../../src/lib/db/combos.ts");
  await providers.createProviderConnection({
    provider: "openai",
    authType: "apikey",
    name: "synthetic-preserved-connection",
    apiKey: "synthetic-provider-not-a-real-credential",
    isActive: false,
  });
  await combos.createCombo({ name: "synthetic-preserved-combo", models: ["openai/synthetic"] });
  await settings.updateSettings({
    sessionsValidAfter: 1_900_000_000,
    revokedDashboardSessions: [{ jti: "synthetic-revoked-session", exp: 4_000_000_000 }],
  });
  const snapshot = () =>
    ["key_value", "provider_connections", "combos"].map((table) =>
      core.getDbInstance().prepare(`SELECT * FROM ${table}`).all()
    );
  const before = snapshot();
  assert.equal(
    (
      await send({
        key: secret(),
        name: "isolated",
        settings: { requireLogin: false },
        providerConnections: [{ id: "injected" }],
        sessionsValidAfter: 0,
      })
    ).status,
    201
  );
  assert.deepEqual(snapshot(), before);
});

test("retired deleted key UUID with usage_history returns 409 without leaking credentials", async () => {
  const id = randomUUID();
  const originalKey = secret();
  assert.equal(
    (
      await send({
        id,
        key: originalKey,
        name: "retire-route",
        usageLimitEnabled: true,
        dailyUsageLimitUsd: 5,
      })
    ).status,
    201
  );
  core
    .getDbInstance()
    .prepare(
      `INSERT INTO usage_history
        (provider, model, api_key_id, api_key_name, tokens_input, tokens_output, success, timestamp)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run("openai", "gpt-4o", id, "retire-route", 12000, 4000, 1, new Date().toISOString());
  assert.equal(await keys.deleteApiKey(id), true);

  const replacementKey = secret();
  const response = await send({
    id,
    key: replacementKey,
    name: "reuse-retired",
    usageLimitEnabled: true,
    dailyUsageLimitUsd: 5,
  });
  assert.equal(response.status, 409);
  const text = await response.text();
  assert.equal(
    text.includes(id) ||
      text.includes(originalKey) ||
      text.includes(replacementKey) ||
      text.includes(sha256(originalKey)) ||
      text.includes(sha256(replacementKey)),
    false
  );
  assert.equal(row(id), undefined);
});

test("import cloud sync pushes without mutating local provider metadata or OAuth credentials", async () => {
  const providers = await import("../../../src/lib/db/providers.ts");
  const connection = (await providers.createProviderConnection({
    provider: "openai",
    authType: "oauth",
    name: "synthetic-cloud-isolated-oauth",
    email: "isolated@example.com",
    accessToken: "local-oauth-access-token",
    refreshToken: "local-oauth-refresh-token",
    expiresAt: "2026-01-02T00:00:00.000Z",
    expiresIn: 1800,
    providerSpecificData: { region: "us-east" },
  })) as { id: string };

  const db = core.getDbInstance();
  db.prepare(
    "UPDATE provider_connections SET updated_at = ?, test_status = ?, last_error = NULL, last_error_at = NULL, error_code = NULL, rate_limited_until = NULL WHERE id = ?"
  ).run("2026-01-01T00:00:00.000Z", "active", connection.id);

  const beforeConnection = await providers.getProviderConnectionById(connection.id);
  const beforeRawRow = db
    .prepare("SELECT * FROM provider_connections WHERE id = ?")
    .get(connection.id);

  await settings.updateSettings({ cloudEnabled: true });
  let fetchCalls = 0;
  let resolveFetch!: () => void;
  const fetchSettled = new Promise<void>((resolve) => {
    resolveFetch = resolve;
  });
  const saved = globalThis.fetch;
  globalThis.fetch = async () => {
    fetchCalls += 1;
    resolveFetch();
    return new Response(
      JSON.stringify({
        changes: { apiKeys: 1, providers: 1 },
        data: {
          providers: {
            [connection.id]: {
              updatedAt: "2099-01-01T00:00:00.000Z",
              expiresAt: "2099-01-02T00:00:00.000Z",
              expiresIn: 9999,
              status: "error",
              lastError: "cloud-injected-error",
              lastErrorAt: "2099-01-01T00:00:00.000Z",
              errorCode: "401",
              rateLimitedUntil: "2099-01-01T01:00:00.000Z",
              accessToken: "cloud-overwritten-access-token",
              refreshToken: "cloud-overwritten-refresh-token",
              providerSpecificData: { region: "hijacked" },
            },
          },
        },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  };

  try {
    const response = await send({ id: randomUUID(), key: secret(), name: "cloud-push-only" });
    assert.equal(response.status, 201);
    await fetchSettled;
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(fetchCalls, 1);

    const afterConnection = await providers.getProviderConnectionById(connection.id);
    const afterRawRow = db
      .prepare("SELECT * FROM provider_connections WHERE id = ?")
      .get(connection.id);
    assert.deepEqual(afterConnection, beforeConnection);
    assert.deepEqual(afterRawRow, beforeRawRow);
  } finally {
    globalThis.fetch = saved;
    await settings.updateSettings({ cloudEnabled: false });
  }
});

test("legacy deleted key IDs owning files or batches return sanitized 409 including in open mode", async () => {
  const db = core.getDbInstance();
  const nowSec = Math.floor(Date.now() / 1000);

  const legacyFileOwnerId = randomUUID();
  db.prepare(
    `INSERT INTO files (id, bytes, created_at, filename, purpose, api_key_id)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).run(`file-${randomUUID()}`, 128, nowSec, "private.jsonl", "batch", legacyFileOwnerId);

  const legacyBatchOwnerId = randomUUID();
  const sharedInputFileId = `file-${randomUUID()}`;
  db.prepare(
    `INSERT INTO files (id, bytes, created_at, filename, purpose, api_key_id)
     VALUES (?, ?, ?, ?, ?, NULL)`
  ).run(sharedInputFileId, 64, nowSec, "shared-input.jsonl", "batch");
  db.prepare(
    `INSERT INTO batches (id, endpoint, completion_window, status, input_file_id, created_at, api_key_id)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(
    `batch-${randomUUID()}`,
    "/v1/chat/completions",
    "24h",
    "in_progress",
    sharedInputFileId,
    nowSec,
    legacyBatchOwnerId
  );

  for (const [label, legacyId] of [
    ["files", legacyFileOwnerId],
    ["batches", legacyBatchOwnerId],
  ] as const) {
    const attemptKey = secret();
    const adminResponse = await send({ id: legacyId, key: attemptKey, name: `claim-${label}` });
    assert.equal(adminResponse.status, 409, `admin import for legacy ${label} owner must fail 409`);
    const adminText = await adminResponse.text();
    assert.equal(
      adminText.includes(legacyId) ||
        adminText.includes(attemptKey) ||
        adminText.includes(sha256(attemptKey)),
      false
    );
    assert.equal(row(legacyId), undefined);
  }

  await settings.updateSettings({ requireLogin: false });
  try {
    for (const [label, legacyId] of [
      ["files", legacyFileOwnerId],
      ["batches", legacyBatchOwnerId],
    ] as const) {
      const attemptKey = secret();
      const openResponse = await send(
        { id: legacyId, key: attemptKey, name: `open-claim-${label}` },
        null
      );
      assert.equal(
        openResponse.status,
        409,
        `open-mode import for legacy ${label} owner must fail 409`
      );
      const openText = await openResponse.text();
      assert.equal(
        openText.includes(legacyId) ||
          openText.includes(attemptKey) ||
          openText.includes(sha256(attemptKey)),
        false
      );
      assert.equal(row(legacyId), undefined);
    }
  } finally {
    await settings.updateSettings({ requireLogin: true });
  }
});

test("live key owning files and batches rows still returns 200 on exact (id, key) retry", async () => {
  const db = core.getDbInstance();
  const nowSec = Math.floor(Date.now() / 1000);
  const id = randomUUID();
  const key = secret();

  assert.equal((await send({ id, key, name: "live-file-batch-owner" })).status, 201);
  const fileId = `file-${randomUUID()}`;
  db.prepare(
    `INSERT INTO files (id, bytes, created_at, filename, purpose, api_key_id)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).run(fileId, 256, nowSec, "live.jsonl", "batch", id);
  db.prepare(
    `INSERT INTO batches (id, endpoint, completion_window, status, input_file_id, created_at, api_key_id)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(`batch-${randomUUID()}`, "/v1/chat/completions", "24h", "completed", fileId, nowSec, id);

  const before = row(id);
  const retryResponse = await send({ id, key, name: "ignored-retry-name" });
  assert.equal(retryResponse.status, 200);
  const value = await retryResponse.json();
  assert.equal(value.id, id);
  assert.equal(value.name, "live-file-batch-owner");
  assert.deepEqual(row(id), before);
});
