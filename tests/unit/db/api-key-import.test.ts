import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { fork } from "node:child_process";
import { once } from "node:events";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "key-import-db-"));
Object.assign(process.env, {
  DATA_DIR: dataDir,
  DISABLE_SQLITE_AUTO_BACKUP: "true",
  JWT_SECRET: "synthetic-import-db-jwt",
  API_KEY_SECRET: "synthetic-import-db-secret",
  OMNIROUTE_DISABLE_REDIS_AUTH_CACHE: "1",
});
delete process.env.OMNIROUTE_API_KEY;
delete process.env.ROUTER_API_KEY;
const core = await import("../../../src/lib/db/core.ts");
const keys = await import("../../../src/lib/db/apiKeys.ts");
const domain = await import("../../../src/lib/db/apiKeyImport.ts");
const db = core.getDbInstance();
await keys.getApiKeys();
const secret = () => `sk-${randomUUID().replaceAll("-", "")}`;
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
test.after(() => {
  keys.resetApiKeyState();
  core.resetDbInstance();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test("synchronous domain returns a committed, fully configured key and clears cached misses", async () => {
  const key = secret();
  assert.equal(await keys.validateApiKey(key), false);
  const result = domain.importApiKey(
    {
      key,
      name: "domain",
      noLog: true,
      allowUsageCommand: true,
      usageLimitEnabled: true,
      dailyUsageLimitUsd: 5,
    },
    "synthetic-machine"
  );
  assert.equal(result instanceof Promise, false, "no await may escape the SQLite critical section");
  assert.equal(result.created, true);
  const stored = await keys.getApiKeyById(result.id);
  assert.equal(stored?.noLog, true);
  assert.equal(stored?.dailyUsageLimitUsd, 5);
  assert.equal(await keys.validateApiKey(key), true);
});

test("failure after insert rolls back key and trigger side effects, leaving connection usable", () => {
  db.exec("CREATE TABLE import_test_effects (marker TEXT)");
  db.exec(`CREATE TRIGGER import_test_failure AFTER INSERT ON api_keys
    WHEN NEW.name = 'rollback' BEGIN
      INSERT INTO import_test_effects VALUES ('partial');
      SELECT RAISE(FAIL, 'synthetic import failure');
    END`);
  const id = randomUUID();
  try {
    assert.throws(() =>
      domain.importApiKey({ id, key: secret(), name: "rollback", noLog: true }, "synthetic-machine")
    );
    assert.equal(db.prepare("SELECT * FROM api_keys WHERE id = ?").get(id), undefined);
    assert.deepEqual(db.prepare("SELECT * FROM import_test_effects").all(), []);
  } finally {
    db.exec("DROP TRIGGER import_test_failure; DROP TABLE import_test_effects");
  }
  assert.equal(
    domain.importApiKey({ key: secret(), name: "after-rollback" }, "synthetic-machine").created,
    true
  );
});

test("legacy missing-hash value conflicts without rewriting the legacy row", () => {
  const id = randomUUID();
  const key = secret();
  db.prepare(
    "INSERT INTO api_keys (id, name, key, machine_id, created_at) VALUES (?, ?, ?, ?, ?)"
  ).run(id, "legacy", key, "synthetic-machine", "2020-01-01");
  const before = db.prepare("SELECT * FROM api_keys WHERE id = ?").get(id);
  assert.throws(() => domain.importApiKey({ key, name: "duplicate" }, "synthetic-machine"), {
    code: "API_KEY_IMPORT_CONFLICT",
  });
  assert.deepEqual(db.prepare("SELECT * FROM api_keys WHERE id = ?").get(id), before);
});

test("legacy missing-hash row at the same id is an idempotent retry without mutation", () => {
  const id = randomUUID();
  const key = secret();
  db.prepare(
    "INSERT INTO api_keys (id, name, key, machine_id, created_at) VALUES (?, ?, ?, ?, ?)"
  ).run(id, "legacy-retry", key, "synthetic-machine", "2020-01-01");
  const before = db.prepare("SELECT * FROM api_keys WHERE id = ?").get(id);
  assert.deepEqual(domain.importApiKey({ id, key, name: "ignored" }, "synthetic-machine"), {
    id,
    created: false,
  });
  assert.deepEqual(db.prepare("SELECT * FROM api_keys WHERE id = ?").get(id), before);
});

test("both configured env keys (the self-loop bearer when set) are reserved", () => {
  const a = secret();
  const b = secret();
  process.env.OMNIROUTE_API_KEY = a;
  process.env.ROUTER_API_KEY = b;
  try {
    for (const key of [a, b]) {
      assert.throws(() => domain.importApiKey({ key, name: "reserved" }, "synthetic-machine"), {
        code: "API_KEY_IMPORT_CONFLICT",
      });
    }
  } finally {
    delete process.env.OMNIROUTE_API_KEY;
    delete process.env.ROUTER_API_KEY;
  }
});

test("independent SQLite connections race on duplicate plaintext: exactly one insert", async () => {
  // Exercise cold fallback DDL as well as warm-row identity contention.
  db.exec("ALTER TABLE api_keys DROP COLUMN chaos_mode_enabled");
  const children = Array.from({ length: 4 }, () =>
    fork("tests/helpers/apiKeyImportWorker.ts", [], {
      execArgv: ["--import", "tsx/esm"],
      env: { ...process.env, DATA_DIR: dataDir },
      stdio: ["ignore", "ignore", "pipe", "ipc"],
    })
  );
  try {
    await Promise.all(
      children.map(async (child) => {
        const [message] = await once(child, "message");
        assert.equal(message, "ready");
      })
    );
    const key = secret();
    const results = await Promise.all(
      children.map(async (child) => {
        const message = once(child, "message");
        child.send({ id: randomUUID(), key });
        return (await message)[0] as { status: number | string };
      })
    );
    assert.equal(results.filter((r) => r.status === 201).length, 1);
    assert.equal(results.filter((r) => r.status === "API_KEY_IMPORT_CONFLICT").length, 3);
    const rows = db.prepare("SELECT * FROM api_keys WHERE key_hash = ?").all(sha256(key)) as Record<
      string,
      unknown
    >[];
    assert.equal(rows.length, 1);
    assert.equal(rows[0].no_log, 1);
    assert.equal(rows[0].usage_limit_enabled, 1);
    assert.equal(rows[0].daily_usage_limit_usd, 5);
    assert.equal(rows[0].chaos_mode_enabled, 1);
  } finally {
    for (const child of children) child.kill();
  }
});

test("deleting a key reserves its UUID against future imports even without usage_history", async () => {
  const id = randomUUID();
  const key = secret();
  assert.deepEqual(domain.importApiKey({ id, key, name: "retire-empty" }, "synthetic-machine"), {
    id,
    created: true,
  });
  assert.equal(await keys.deleteApiKey(id), true);
  assert.throws(
    () => domain.importApiKey({ id, key: secret(), name: "reuse-new" }, "synthetic-machine"),
    { code: "API_KEY_IMPORT_CONFLICT" }
  );
  assert.throws(() => domain.importApiKey({ id, key, name: "reuse-same" }, "synthetic-machine"), {
    code: "API_KEY_IMPORT_CONFLICT",
  });
  assert.equal(db.prepare("SELECT * FROM api_keys WHERE id = ?").get(id), undefined);
});

test("deleting a key with recorded usage_history blocks UUID reuse and protects spend accounting", async () => {
  const id = randomUUID();
  const key = secret();
  assert.equal(
    domain.importApiKey(
      { id, key, name: "retire-used", usageLimitEnabled: true, dailyUsageLimitUsd: 1 },
      "synthetic-machine"
    ).created,
    true
  );
  db.prepare(
    `INSERT INTO usage_history
      (provider, model, api_key_id, api_key_name, tokens_input, tokens_output, success, timestamp)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run("openai", "gpt-4o", id, "retire-used", 5000, 2000, 1, new Date().toISOString());
  assert.equal(await keys.deleteApiKey(id), true);
  assert.throws(
    () =>
      domain.importApiKey(
        {
          id,
          key: secret(),
          name: "fresh-same-id",
          usageLimitEnabled: true,
          dailyUsageLimitUsd: 1,
        },
        "synthetic-machine"
      ),
    { code: "API_KEY_IMPORT_CONFLICT" }
  );
  assert.equal(db.prepare("SELECT * FROM api_keys WHERE id = ?").get(id), undefined);
});

test("pre-existing usage_history provenance without a tombstone still blocks UUID reuse", () => {
  const historicalId = randomUUID();
  db.prepare(
    `INSERT INTO usage_history
      (provider, model, api_key_id, api_key_name, tokens_input, tokens_output, success, timestamp)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run("openai", "gpt-4o", historicalId, "legacy-deleted", 1000, 500, 1, new Date().toISOString());
  assert.throws(
    () =>
      domain.importApiKey(
        { id: historicalId, key: secret(), name: "historical-reuse" },
        "synthetic-machine"
      ),
    { code: "API_KEY_IMPORT_CONFLICT" }
  );
  assert.equal(db.prepare("SELECT * FROM api_keys WHERE id = ?").get(historicalId), undefined);
});

test("live key with usage_history still allows idempotent retry; deleting missing UUID does not retire it", async () => {
  const liveId = randomUUID();
  const liveKey = secret();
  assert.equal(
    domain.importApiKey({ id: liveId, key: liveKey, name: "live-used" }, "synthetic-machine")
      .created,
    true
  );
  db.prepare(
    `INSERT INTO usage_history
      (provider, model, api_key_id, api_key_name, tokens_input, tokens_output, success, timestamp)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run("openai", "gpt-4o", liveId, "live-used", 100, 50, 1, new Date().toISOString());
  assert.deepEqual(
    domain.importApiKey({ id: liveId, key: liveKey, name: "ignored" }, "synthetic-machine"),
    { id: liveId, created: false }
  );

  const unusedId = randomUUID();
  assert.equal(await keys.deleteApiKey(unusedId), false);
  assert.deepEqual(
    domain.importApiKey({ id: unusedId, key: secret(), name: "fresh-unused" }, "synthetic-machine"),
    { id: unusedId, created: true }
  );
});

test("legacy deleted key IDs without tombstones owning files, batches, or scoped rows block reuse", () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const nowIso = new Date().toISOString();

  const fileOwnerId = randomUUID();
  db.prepare(
    `INSERT INTO files (id, bytes, created_at, filename, purpose, api_key_id)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).run(`file-${randomUUID()}`, 128, nowSec, "legacy.jsonl", "batch", fileOwnerId);

  const batchOwnerId = randomUUID();
  const sharedInputFileId = `file-${randomUUID()}`;
  db.prepare(
    `INSERT INTO files (id, bytes, created_at, filename, purpose, api_key_id)
     VALUES (?, ?, ?, ?, ?, NULL)`
  ).run(sharedInputFileId, 64, nowSec, "shared.jsonl", "batch");
  db.prepare(
    `INSERT INTO batches (id, endpoint, completion_window, status, input_file_id, created_at, api_key_id)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(
    `batch-${randomUUID()}`,
    "/v1/chat/completions",
    "24h",
    "completed",
    sharedInputFileId,
    nowSec,
    batchOwnerId
  );

  const callLogOwnerId = randomUUID();
  db.prepare("INSERT INTO call_logs (id, timestamp, api_key_id) VALUES (?, ?, ?)").run(
    `call-${randomUUID()}`,
    nowIso,
    callLogOwnerId
  );

  const syncTokenOwnerId = randomUUID();
  db.prepare(
    "INSERT INTO sync_tokens (id, name, token_hash, sync_api_key_id) VALUES (?, ?, ?, ?)"
  ).run(`st-${randomUUID()}`, "legacy-sync", sha256(secret()), syncTokenOwnerId);

  const leaseOwnerId = randomUUID();
  db.prepare(
    `INSERT INTO exclusive_connection_leases
      (lease_owner_hash, api_key_id, provider, connection_id, generation, state, acquired_at, renewed_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    sha256(leaseOwnerId),
    leaseOwnerId,
    "openai",
    randomUUID(),
    1,
    "RELEASED",
    nowIso,
    nowIso,
    nowIso
  );

  const overrideOwnerId = randomUUID();
  db.prepare(
    `INSERT INTO auto_candidate_overrides (id, api_key_id, auto_channel, connection_id, excluded, created_at)
     VALUES (?, ?, ?, ?, 1, ?)`
  ).run(`ovr-${randomUUID()}`, overrideOwnerId, "auto/default", randomUUID(), nowIso);

  const modelCapOwnerId = randomUUID();
  db.prepare(
    `INSERT INTO quota_allocation_model_caps (pool_id, api_key_id, model, cap_value, cap_unit)
     VALUES (?, ?, ?, ?, ?)`
  ).run(`pool-${randomUUID()}`, modelCapOwnerId, "gpt-4o", 100, "requests");

  const contextSourceOwnerId = randomUUID();
  // Simulate a pre-FK legacy orphan row in api_key_context_sources.
  db.exec("PRAGMA foreign_keys = OFF");
  try {
    db.prepare("INSERT INTO api_key_context_sources (api_key_id, source_type) VALUES (?, ?)").run(
      contextSourceOwnerId,
      "obsidian"
    );
  } finally {
    db.exec("PRAGMA foreign_keys = ON");
  }

  const conversationOwnerId = randomUUID();
  db.prepare(
    `INSERT INTO agentic_conversations
      (id, api_key_id, fingerprint_hash, last_message_count, last_messages_hash, turn_count, first_seen_at, last_seen_at)
     VALUES (?, ?, ?, 1, ?, 1, ?, ?)`
  ).run(`conv-${randomUUID()}`, conversationOwnerId, sha256("fp"), sha256("msg"), nowIso, nowIso);

  for (const [label, historicalId] of [
    ["files", fileOwnerId],
    ["batches", batchOwnerId],
    ["call_logs", callLogOwnerId],
    ["sync_tokens", syncTokenOwnerId],
    ["exclusive_connection_leases", leaseOwnerId],
    ["auto_candidate_overrides", overrideOwnerId],
    ["quota_allocation_model_caps", modelCapOwnerId],
    ["api_key_context_sources", contextSourceOwnerId],
    ["agentic_conversations", conversationOwnerId],
  ] as const) {
    assert.throws(
      () =>
        domain.importApiKey(
          { id: historicalId, key: secret(), name: `reuse-${label}` },
          "synthetic-machine"
        ),
      { code: "API_KEY_IMPORT_CONFLICT" },
      `expected ${label} row to block legacy key ID reuse`
    );
    assert.equal(db.prepare("SELECT * FROM api_keys WHERE id = ?").get(historicalId), undefined);
  }
});

test("live key owning files and batches rows still supports exact (id, key) idempotent retry", () => {
  const liveId = randomUUID();
  const liveKey = secret();
  const nowSec = Math.floor(Date.now() / 1000);
  assert.deepEqual(
    domain.importApiKey({ id: liveId, key: liveKey, name: "live-owner" }, "synthetic-machine"),
    { id: liveId, created: true }
  );
  const fileId = `file-${randomUUID()}`;
  db.prepare(
    `INSERT INTO files (id, bytes, created_at, filename, purpose, api_key_id)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).run(fileId, 256, nowSec, "owned.jsonl", "batch", liveId);
  db.prepare(
    `INSERT INTO batches (id, endpoint, completion_window, status, input_file_id, created_at, api_key_id)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(
    `batch-${randomUUID()}`,
    "/v1/chat/completions",
    "24h",
    "in_progress",
    fileId,
    nowSec,
    liveId
  );

  assert.deepEqual(
    domain.importApiKey({ id: liveId, key: liveKey, name: "ignored" }, "synthetic-machine"),
    { id: liveId, created: false }
  );
  assert.throws(
    () =>
      domain.importApiKey({ id: liveId, key: secret(), name: "wrong-key" }, "synthetic-machine"),
    { code: "API_KEY_IMPORT_CONFLICT" }
  );
});
