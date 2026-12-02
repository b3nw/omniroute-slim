import assert from "node:assert/strict";
import { after, test } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";

const MIGRATION = "231_daily_cached_input.sql";
const migrationsDir = fs.mkdtempSync(path.join(os.tmpdir(), "cached-input-migration-"));
fs.copyFileSync(
  fileURLToPath(new URL(`../../src/lib/db/migrations/${MIGRATION}`, import.meta.url)),
  path.join(migrationsDir, MIGRATION)
);
const old = process.env.OMNIROUTE_MIGRATIONS_DIR;
process.env.OMNIROUTE_MIGRATIONS_DIR = migrationsDir;
const { runMigrations } = await import("../../src/lib/db/migrationRunner.ts");
after(() => {
  if (old === undefined) delete process.env.OMNIROUTE_MIGRATIONS_DIR;
  else process.env.OMNIROUTE_MIGRATIONS_DIR = old;
  fs.rmSync(migrationsDir, { recursive: true, force: true });
});

type Migratable = Parameters<typeof runMigrations>[0];

test("cached-input migration keeps legacy archives unknown and replays safely", () => {
  const db = new Database(":memory:");
  try {
    db.exec(
      "CREATE TABLE daily_usage_summary (id INTEGER PRIMARY KEY, total_input_tokens INTEGER); INSERT INTO daily_usage_summary VALUES (1, 100);"
    );
    runMigrations(db as unknown as Migratable);
    runMigrations(db as unknown as Migratable);
    // An archive written before the migration has no retained cache-read count:
    // it must read as unknown (NULL), never as a measured zero.
    assert.deepEqual(db.prepare("SELECT * FROM daily_usage_summary").get(), {
      id: 1,
      total_input_tokens: 100,
      total_cache_read_tokens: null,
    });
    db.prepare("UPDATE daily_usage_summary SET total_cache_read_tokens = 60").run();
    db.prepare("DELETE FROM _omniroute_migrations WHERE version='231'").run();
    runMigrations(db as unknown as Migratable);
    assert.equal(
      (
        db.prepare("SELECT total_cache_read_tokens AS n FROM daily_usage_summary").get() as {
          n: number;
        }
      ).n,
      60
    );
    assert.deepEqual(
      db.prepare("SELECT version, name FROM _omniroute_migrations WHERE version='231'").get(),
      { version: "231", name: "daily_cached_input" }
    );
  } finally {
    db.close();
  }
});
