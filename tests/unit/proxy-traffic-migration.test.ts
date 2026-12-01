import assert from "node:assert/strict";
import { after, test } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";

// #16455 (Slim): upstream ships this table as 232 with draft-slot reconciliation; Slim never
// published those drafts, so it is the next contiguous migration with no renames.
const MIGRATION = "178_proxy_payload_traffic.sql";
const migrationsDir = fs.mkdtempSync(path.join(os.tmpdir(), "proxy-traffic-migration-"));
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

test("proxy payload traffic migration creates the additive counter table once", () => {
  const db = new Database(":memory:");
  try {
    runMigrations(db as unknown as Migratable);
    runMigrations(db as unknown as Migratable);
    const applied = db
      .prepare("SELECT version, name FROM _omniroute_migrations WHERE version = '178'")
      .all();
    assert.deepEqual(applied, [{ version: "178", name: "proxy_payload_traffic" }]);
    const columns = (
      db.prepare("PRAGMA table_info(proxy_payload_traffic)").all() as Array<{ name: string }>
    ).map((column) => column.name);
    assert.deepEqual(columns, [
      "route_key",
      "proxy_id",
      "route_kind",
      "upload_bytes",
      "download_bytes",
      "attempts",
      "known_upload_attempts",
      "completed_downloads",
      "failed_attempts",
      "cancelled_downloads",
      "errored_downloads",
      "started_at",
      "updated_at",
    ]);
    assert.throws(
      () =>
        db
          .prepare(
            "INSERT INTO proxy_payload_traffic (route_key, route_kind, started_at, updated_at) VALUES ('x', 'bogus', 'a', 'a')"
          )
          .run(),
      /CHECK constraint failed/
    );
  } finally {
    db.close();
  }
});
