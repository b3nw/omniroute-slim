/**
 * OmniRoute-Slim v3.8.55 Migration Sync & Upgrade Verification Tests
 *
 * Covers:
 * 1. Fresh DB migration (`001`..`241` + `202611*` + `slim-001`) succeeds end-to-end.
 * 2. Simulated Slim `v3.8.55` DB (seeded with `001`..`170` + Slim's original `171`..`178`
 *    DDL and `_omniroute_migrations` rows) upgrades cleanly via `runMigrations()` with
 *    zero errors, rescuing all 8 slots (`171`..`178`) without losing columns or data.
 * 3. `MAX_PENDING_MIGRATIONS` (50) safety check with `isAutomatedTestProcess` bypassed
 *    (`withNonTestEnvironment`) allows the Slim `v3.8.55` -> `241` + `202611*` + `slim-001`
 *    upgrade (>80 pending migrations) via `inferPhysicalSchemaBaseline` +
 *    `getPlausiblePendingCount` instead of throwing `MigrationSafetyAbortError`.
 * 4. Built-in `slim-migrations` isolation/override env guards (`OMNIROUTE_MIGRATIONS_DIR`,
 *    `OMNIROUTE_DISABLE_SLIM_MIGRATIONS=1`, `OMNIROUTE_SLIM_MIGRATIONS_DIR`, and
 *    `OMNIROUTE_EXTRA_MIGRATIONS_DIRS` namespace collision check).
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import Database from "better-sqlite3";
import { createBetterSqliteAdapter } from "../../../src/lib/db/adapters/betterSqliteAdapter.ts";
import {
  ensureCallLogsColumns,
  ensureProviderConnectionsColumns,
  ensureUsageHistoryColumns,
} from "../../../src/lib/db/schemaColumns.ts";
import {
  getPlausiblePendingCount,
  inferPhysicalSchemaBaseline,
} from "../../../src/lib/db/migrationRunner/schemaState.ts";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const REAL_MIGRATIONS_DIR = path.join(REPO_ROOT, "src", "lib", "db", "migrations");
const REAL_SLIM_MIGRATIONS_DIR = path.join(REPO_ROOT, "src", "lib", "db", "slim-migrations");

const SLIM_LEGACY_171_TO_178: Record<string, string> = {
  "171_call_logs_ttft_ms.sql": `ALTER TABLE call_logs ADD COLUMN ttft_ms INTEGER DEFAULT NULL;\n`,
  "172_usage_history_request_units.sql": `ALTER TABLE usage_history ADD COLUMN request_units INTEGER DEFAULT 1;\n`,
  "173_call_logs_cache_write_tiers.sql": [
    "ALTER TABLE call_logs ADD COLUMN tokens_cache_creation_5m REAL CHECK(tokens_cache_creation_5m >= 0);",
    "ALTER TABLE call_logs ADD COLUMN tokens_cache_creation_1h REAL CHECK(tokens_cache_creation_1h >= 0);",
    "ALTER TABLE call_logs ADD COLUMN cache_creation_tier_status TEXT;",
    "ALTER TABLE call_logs ADD COLUMN cache_write_cost_usd REAL CHECK(cache_write_cost_usd >= 0);",
    "ALTER TABLE call_logs ADD COLUMN cache_write_priced_tokens REAL CHECK(cache_write_priced_tokens >= 0);",
  ].join("\n"),
  "174_api_key_five_hour_limit.sql": `ALTER TABLE api_keys ADD COLUMN five_hour_usage_limit_usd REAL;\n`,
  "175_usage_history_provider_cost_usd.sql": `ALTER TABLE usage_history ADD COLUMN provider_cost_usd REAL CHECK(provider_cost_usd >= 0);\n`,
  "176_api_key_self_service_settings.sql": `CREATE TABLE IF NOT EXISTS api_key_self_service_settings (
  api_key_id                  TEXT PRIMARY KEY,
  shared_quota_providers      TEXT NULL,
  anthropic_ratelimit_headers TEXT NOT NULL DEFAULT 'forward',
  updated_at                  TEXT NOT NULL DEFAULT (datetime('now'))
);\n`,
  "177_daily_cached_input.sql": `ALTER TABLE daily_usage_summary ADD COLUMN total_cache_read_tokens INTEGER DEFAULT NULL;\n`,
  "178_proxy_payload_traffic.sql": `CREATE TABLE IF NOT EXISTS proxy_payload_traffic (
  route_key TEXT PRIMARY KEY,
  proxy_id TEXT,
  route_kind TEXT NOT NULL CHECK (route_kind IN ('registry', 'legacy', 'direct', 'unattributed')),
  upload_bytes INTEGER NOT NULL DEFAULT 0 CHECK (upload_bytes >= 0),
  download_bytes INTEGER NOT NULL DEFAULT 0 CHECK (download_bytes >= 0),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  known_upload_attempts INTEGER NOT NULL DEFAULT 0 CHECK (known_upload_attempts >= 0),
  completed_downloads INTEGER NOT NULL DEFAULT 0 CHECK (completed_downloads >= 0),
  failed_attempts INTEGER NOT NULL DEFAULT 0 CHECK (failed_attempts >= 0),
  cancelled_downloads INTEGER NOT NULL DEFAULT 0 CHECK (cancelled_downloads >= 0),
  errored_downloads INTEGER NOT NULL DEFAULT 0 CHECK (errored_downloads >= 0),
  started_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);\n`,
};

async function importFreshRunner() {
  const url = pathToFileURL(path.join(REPO_ROOT, "src", "lib", "db", "migrationRunner.ts")).href;
  return import(`${url}?test=${Date.now()}-${Math.random().toString(16).slice(2)}`);
}

function withEnv<T>(
  overrides: Record<string, string | undefined>,
  fn: () => T | Promise<T>
): Promise<T> {
  const saved: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(overrides)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    });
}

function withNonTestEnvironment<T>(fn: () => T): T {
  const originalNodeEnv = process.env.NODE_ENV;
  const originalVitest = process.env.VITEST;
  const originalTestContext = process.env.NODE_TEST_CONTEXT;
  const originalJestWorker = process.env.JEST_WORKER_ID;
  const originalDisableAutoBackup = process.env.DISABLE_SQLITE_AUTO_BACKUP;
  const originalMaxPending = process.env.OMNIROUTE_MAX_PENDING_MIGRATIONS;
  const originalArgv = [...process.argv];
  const originalExecArgv = [...process.execArgv];

  delete process.env.NODE_ENV;
  delete process.env.VITEST;
  delete process.env.NODE_TEST_CONTEXT;
  delete process.env.JEST_WORKER_ID;
  delete process.env.DISABLE_SQLITE_AUTO_BACKUP;
  delete process.env.OMNIROUTE_MAX_PENDING_MIGRATIONS;
  process.argv = process.argv.filter((arg) => !arg.includes("test"));
  process.execArgv = process.execArgv.filter((arg) => !arg.includes("test"));

  try {
    return fn();
  } finally {
    process.argv = originalArgv;
    process.execArgv = originalExecArgv;
    if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = originalNodeEnv;
    if (originalVitest === undefined) delete process.env.VITEST;
    else process.env.VITEST = originalVitest;
    if (originalTestContext === undefined) delete process.env.NODE_TEST_CONTEXT;
    else process.env.NODE_TEST_CONTEXT = originalTestContext;
    if (originalJestWorker === undefined) delete process.env.JEST_WORKER_ID;
    else process.env.JEST_WORKER_ID = originalJestWorker;
    if (originalDisableAutoBackup === undefined) delete process.env.DISABLE_SQLITE_AUTO_BACKUP;
    else process.env.DISABLE_SQLITE_AUTO_BACKUP = originalDisableAutoBackup;
    if (originalMaxPending === undefined) delete process.env.OMNIROUTE_MAX_PENDING_MIGRATIONS;
    else process.env.OMNIROUTE_MAX_PENDING_MIGRATIONS = originalMaxPending;
  }
}

function getColumnNames(
  db: ReturnType<typeof createBetterSqliteAdapter>,
  table: string
): Set<string> {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  return new Set(rows.map((r) => r.name));
}

function getAppliedMap(db: ReturnType<typeof createBetterSqliteAdapter>): Map<string, string> {
  const rows = db.prepare("SELECT version, name FROM _omniroute_migrations").all() as Array<{
    version: string;
    name: string;
  }>;
  return new Map(rows.map((r) => [r.version, r.name]));
}

function loadCoreBaseSchemaSql(): string {
  const coreSource = fs.readFileSync(path.join(REPO_ROOT, "src", "lib", "db", "core.ts"), "utf8");
  const match = /const SCHEMA_SQL = `([\s\S]*?)`;/.exec(coreSource);
  assert.ok(match, "expected SCHEMA_SQL in src/lib/db/core.ts");
  return match[1];
}

function seedCoreBaseSchema(db: ReturnType<typeof createBetterSqliteAdapter>): void {
  db.exec(loadCoreBaseSchemaSql());
  ensureProviderConnectionsColumns(db);
  ensureUsageHistoryColumns(db);
  ensureCallLogsColumns(db);
  db.exec(`
    CREATE TABLE IF NOT EXISTS _omniroute_migrations (
      version TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    INSERT OR IGNORE INTO _omniroute_migrations (version, name)
    VALUES ('001', 'initial_schema');
  `);
}

function copy001To170AndSeedSlim171To178(dir: string): void {
  const entries = fs
    .readdirSync(REAL_MIGRATIONS_DIR)
    .filter((f) => f.endsWith(".sql"))
    .filter((f) => {
      const m = /^(\d{3})_/.exec(f);
      return m !== null && Number.parseInt(m[1], 10) <= 170;
    });
  for (const file of entries) {
    fs.copyFileSync(path.join(REAL_MIGRATIONS_DIR, file), path.join(dir, file));
  }
  for (const [file, sql] of Object.entries(SLIM_LEGACY_171_TO_178)) {
    fs.writeFileSync(path.join(dir, file), sql, "utf8");
  }
}

test("fresh DB migration (001..241 + 202611* + slim-001) applies cleanly", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "slim-fresh-all-"));
  const dbPath = path.join(tmpDir, "storage.sqlite");
  const raw = new Database(dbPath);
  const db = createBetterSqliteAdapter(raw, dbPath);

  try {
    await withEnv(
      {
        OMNIROUTE_MIGRATIONS_DIR: undefined,
        OMNIROUTE_SLIM_MIGRATIONS_DIR: undefined,
        OMNIROUTE_DISABLE_SLIM_MIGRATIONS: undefined,
        OMNIROUTE_EXTRA_MIGRATIONS_DIRS: undefined,
        DISABLE_SQLITE_AUTO_BACKUP: "true",
      },
      async () => {
        const runner = await importFreshRunner();
        const files = runner.getMigrationFiles();
        assert.ok(files.some((f) => f.version === "241"));
        assert.ok(files.some((f) => f.version === "slim-001"));
        assert.equal(files.at(-1)?.version, "slim-001");

        // Seed core.ts inline schema + column healers + 001 marker (matching core.ts boot sequence)
        seedCoreBaseSchema(db);

        const appliedCount = runner.runMigrations(db, {
          isNewDb: true,
          databaseExistedBeforeInitialization: false,
        });
        assert.ok(appliedCount > 250, `expected >250 migrations applied, got ${appliedCount}`);
        assert.equal(runner.runMigrations(db, { isNewDb: false }), 0);

        const applied = getAppliedMap(db);
        assert.equal(applied.get("slim-001"), "usage_history_request_units");
        assert.equal(applied.get("241"), "seen_models");
        const timestampedOnDisk = fs
          .readdirSync(REAL_MIGRATIONS_DIR)
          .filter((f) => /^\d{14}_/.test(f))
          .map((f) => f.split("_")[0]);
        assert.equal(timestampedOnDisk.length, 19);
        for (const ts of timestampedOnDisk) {
          assert.ok(applied.has(ts), `missing timestamped migration ${ts}`);
        }

        const usageCols = getColumnNames(db, "usage_history");
        assert.ok(usageCols.has("request_units"));
        assert.ok(usageCols.has("provider_cost_usd"));
        assert.ok(usageCols.has("provider_credits"));

        const callLogCols = getColumnNames(db, "call_logs");
        assert.ok(callLogCols.has("ttft_ms"));
        assert.ok(callLogCols.has("tokens_cache_creation_5m"));
      }
    );
  } finally {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("simulated Slim v3.8.55 DB upgrades cleanly with safety check enabled (non-test env)", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "slim-upgrade-v3855-"));
  const oldMigrationsDir = path.join(tmpDir, "old-migrations");
  fs.mkdirSync(oldMigrationsDir, { recursive: true });
  copy001To170AndSeedSlim171To178(oldMigrationsDir);

  const dbPath = path.join(tmpDir, "storage.sqlite");
  const raw = new Database(dbPath);
  const db = createBetterSqliteAdapter(raw, dbPath);

  try {
    // Phase 1: Provision a realistic Slim v3.8.55 database (001..170 + Slim 171..178)
    await withEnv(
      {
        OMNIROUTE_MIGRATIONS_DIR: oldMigrationsDir,
        OMNIROUTE_SLIM_MIGRATIONS_DIR: undefined,
        OMNIROUTE_DISABLE_SLIM_MIGRATIONS: undefined,
        OMNIROUTE_EXTRA_MIGRATIONS_DIRS: undefined,
        DISABLE_SQLITE_AUTO_BACKUP: "true",
      },
      async () => {
        const oldRunner = await importFreshRunner();
        seedCoreBaseSchema(db);
        oldRunner.runMigrations(db, {
          isNewDb: true,
          databaseExistedBeforeInitialization: false,
        });

        // Seed representative pre-upgrade Slim v3.8.55 user rows in rescued tables/columns
        db.exec(`
          INSERT INTO usage_history (provider, model, tokens_input, tokens_output, request_units, provider_cost_usd, timestamp)
          VALUES ('openai', 'gpt-4o', 100, 50, 7, 0.0042, '2026-11-01T00:00:00Z');
          INSERT INTO api_keys (id, name, key, machine_id, five_hour_usage_limit_usd, created_at)
          VALUES ('key-1', 'Test Key', 'sk-test-1', 'mach-1', 12.5, '2026-11-01T00:00:00Z');
          INSERT INTO api_key_self_service_settings (api_key_id, shared_quota_providers, anthropic_ratelimit_headers)
          VALUES ('key-1', '["anthropic"]', 'strip');
          INSERT INTO proxy_payload_traffic (route_key, route_kind, upload_bytes, download_bytes, started_at, updated_at)
          VALUES ('direct:default', 'direct', 123, 456, '2026-11-01T00:00:00Z', '2026-11-01T00:00:00Z');
        `);

        const preApplied = getAppliedMap(db);
        assert.equal(preApplied.get("171"), "call_logs_ttft_ms");
        assert.equal(preApplied.get("172"), "usage_history_request_units");
        assert.equal(preApplied.get("173"), "call_logs_cache_write_tiers");
        assert.equal(preApplied.get("174"), "api_key_five_hour_limit");
        assert.equal(preApplied.get("175"), "usage_history_provider_cost_usd");
        assert.equal(preApplied.get("176"), "api_key_self_service_settings");
        assert.equal(preApplied.get("177"), "daily_cached_input");
        assert.equal(preApplied.get("178"), "proxy_payload_traffic");
      }
    );

    // Phase 2: Upgrade to synced v3.8.55 migrations + slim-migrations with production safety guard active
    await withEnv(
      {
        OMNIROUTE_MIGRATIONS_DIR: undefined,
        OMNIROUTE_SLIM_MIGRATIONS_DIR: undefined,
        OMNIROUTE_DISABLE_SLIM_MIGRATIONS: undefined,
        OMNIROUTE_EXTRA_MIGRATIONS_DIRS: undefined,
      },
      async () => {
        const newRunner = await importFreshRunner();
        const files = newRunner.getMigrationFiles();
        const physicalBaseline = inferPhysicalSchemaBaseline(db);
        assert.ok(physicalBaseline !== null, "expected physical schema baseline on existing DB");
        const plausibleFromBaseline = getPlausiblePendingCount(files, physicalBaseline.version);
        const plausibleFrom064 = getPlausiblePendingCount(files, "064");
        assert.ok(
          plausibleFrom064 >= 84,
          `expected getPlausiblePendingCount(files, "064") >= 84, got ${plausibleFrom064}`
        );
        assert.ok(
          plausibleFromBaseline >= plausibleFrom064,
          `expected baseline (${physicalBaseline.version}) plausible count >= 064 count`
        );

        // Run with isAutomatedTestProcess() bypassed -> verifies MAX_PENDING_MIGRATIONS=50 guard passes
        const appliedCount = withNonTestEnvironment(() =>
          newRunner.runMigrations(db, {
            isNewDb: false,
            databaseExistedBeforeInitialization: true,
          })
        );
        assert.ok(
          appliedCount > 50,
          `expected >50 pending migrations applied, got ${appliedCount}`
        );
        assert.equal(
          withNonTestEnvironment(() =>
            newRunner.runMigrations(db, {
              isNewDb: false,
              databaseExistedBeforeInitialization: true,
            })
          ),
          0
        );

        // Verify schema columns
        const usageCols = getColumnNames(db, "usage_history");
        assert.ok(usageCols.has("request_units"), "usage_history.request_units missing");
        assert.ok(usageCols.has("provider_cost_usd"), "usage_history.provider_cost_usd missing");
        assert.ok(usageCols.has("provider_credits"), "usage_history.provider_credits missing");

        const callLogCols = getColumnNames(db, "call_logs");
        assert.ok(callLogCols.has("ttft_ms"), "call_logs.ttft_ms missing");
        assert.ok(
          callLogCols.has("tokens_cache_creation_5m"),
          "call_logs.tokens_cache_creation_5m missing"
        );

        // Verify preserved user data
        const usageRow = db
          .prepare("SELECT request_units, provider_cost_usd, provider_credits FROM usage_history")
          .get() as {
          request_units: number;
          provider_cost_usd: number;
          provider_credits: number | null;
        };
        assert.deepEqual(usageRow, {
          request_units: 7,
          provider_cost_usd: 0.0042,
          provider_credits: null,
        });
        const trafficRow = db
          .prepare(
            "SELECT upload_bytes, download_bytes FROM proxy_payload_traffic WHERE route_key = 'direct:default'"
          )
          .get() as { upload_bytes: number; download_bytes: number };
        assert.deepEqual(trafficRow, { upload_bytes: 123, download_bytes: 456 });

        // Verify _omniroute_migrations ledger contents
        const applied = getAppliedMap(db);
        const expectedCanonicalNames = new Map<string, string>();
        for (const file of fs.readdirSync(REAL_MIGRATIONS_DIR).filter((f) => f.endsWith(".sql"))) {
          const match = /^(\d+)_(.+)\.sql$/.exec(file);
          if (match) expectedCanonicalNames.set(match[1], match[2]);
        }
        for (let v = 171; v <= 241; v++) {
          const version = String(v).padStart(3, "0");
          assert.equal(
            applied.get(version),
            expectedCanonicalNames.get(version),
            `canonical migration ${version} missing or mismatched in ledger`
          );
        }
        for (const [version, name] of expectedCanonicalNames.entries()) {
          if (/^\d{14}$/.test(version)) {
            assert.equal(applied.get(version), name, `timestamped migration ${version} missing`);
          }
        }
        assert.equal(applied.get("slim-001"), "usage_history_request_units");
        assert.equal(
          applied.get("legacy-175-usage_history_provider_cost_usd"),
          "usage_history_provider_cost_usd"
        );

        // Pre-migration backup should have been created next to storage.sqlite
        const backupDir = path.join(tmpDir, "db_backups");
        assert.ok(fs.existsSync(backupDir) && fs.readdirSync(backupDir).length > 0);
      }
    );
  } finally {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("built-in slim-migrations env guards and extra-dirs collision protection", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "slim-env-guards-"));
  const syntheticCore = path.join(tmpDir, "core");
  const customExtra = path.join(tmpDir, "extra");
  fs.mkdirSync(syntheticCore, { recursive: true });
  fs.mkdirSync(customExtra, { recursive: true });
  fs.writeFileSync(path.join(syntheticCore, "001_init.sql"), "CREATE TABLE t (id INTEGER);\n");
  fs.writeFileSync(path.join(customExtra, "001_custom.sql"), "CREATE TABLE c (id INTEGER);\n");

  try {
    // 1. OMNIROUTE_MIGRATIONS_DIR set without OMNIROUTE_SLIM_MIGRATIONS_DIR -> no slim-001
    await withEnv(
      {
        OMNIROUTE_MIGRATIONS_DIR: syntheticCore,
        OMNIROUTE_SLIM_MIGRATIONS_DIR: undefined,
        OMNIROUTE_DISABLE_SLIM_MIGRATIONS: undefined,
        OMNIROUTE_EXTRA_MIGRATIONS_DIRS: undefined,
      },
      async () => {
        const runner = await importFreshRunner();
        assert.deepEqual(
          runner.getMigrationFiles().map((f) => f.version),
          ["001"]
        );
      }
    );

    // 2. OMNIROUTE_MIGRATIONS_DIR + OMNIROUTE_SLIM_MIGRATIONS_DIR -> includes slim-001
    await withEnv(
      {
        OMNIROUTE_MIGRATIONS_DIR: syntheticCore,
        OMNIROUTE_SLIM_MIGRATIONS_DIR: REAL_SLIM_MIGRATIONS_DIR,
        OMNIROUTE_DISABLE_SLIM_MIGRATIONS: undefined,
        OMNIROUTE_EXTRA_MIGRATIONS_DIRS: undefined,
      },
      async () => {
        const runner = await importFreshRunner();
        assert.deepEqual(
          runner.getMigrationFiles().map((f) => f.version),
          ["001", "slim-001"]
        );
      }
    );

    // 3. OMNIROUTE_DISABLE_SLIM_MIGRATIONS=1 disables even when OMNIROUTE_SLIM_MIGRATIONS_DIR is set
    await withEnv(
      {
        OMNIROUTE_MIGRATIONS_DIR: undefined,
        OMNIROUTE_SLIM_MIGRATIONS_DIR: REAL_SLIM_MIGRATIONS_DIR,
        OMNIROUTE_DISABLE_SLIM_MIGRATIONS: "1",
        OMNIROUTE_EXTRA_MIGRATIONS_DIRS: undefined,
      },
      async () => {
        const runner = await importFreshRunner();
        assert.ok(!runner.getMigrationFiles().some((f) => f.version.startsWith("slim-")));
      }
    );

    // 4. User OMNIROUTE_EXTRA_MIGRATIONS_DIRS with namespace "slim" throws collision error when built-in slim is active
    await withEnv(
      {
        OMNIROUTE_MIGRATIONS_DIR: undefined,
        OMNIROUTE_SLIM_MIGRATIONS_DIR: undefined,
        OMNIROUTE_DISABLE_SLIM_MIGRATIONS: undefined,
        OMNIROUTE_EXTRA_MIGRATIONS_DIRS: `slim=${customExtra}`,
      },
      async () => {
        const runner = await importFreshRunner();
        assert.throws(() => runner.getMigrationFiles(), /collides with built-in Slim migrations/i);
      }
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
