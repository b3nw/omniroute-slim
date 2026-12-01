/**
 * Issue #20 — Remove synchronous VACUUM from cleanup scheduler and stagger DB maintenance jobs.
 *
 * Uses an isolated temp DATA_DIR against the real SQLite adapter (mirroring
 * tests/unit/telemetry-auto-cleanup-6848.test.ts and tests/unit/db/vacuum-scheduler.test.ts)
 * and deterministic node:test mocked timers so scheduler tests have zero wall-clock races.
 */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-issue20-cleanup-"));
const originalDataDir = process.env.DATA_DIR;
process.env.DATA_DIR = TEST_DATA_DIR;

const core = await import("../../src/lib/db/core.ts");
core.resetDbInstance();

const { startCleanupScheduler, stopCleanupScheduler } = await import("../../src/lib/db/cleanup.ts");

const DAY_MS = 86_400_000;
const DEFAULT_STARTUP_DELAY_MS = 30_000;
const DEFAULT_INITIAL_PERIODIC_DELAY_MS = 4 * 60 * 60 * 1000;
const DEFAULT_INTERVAL_MS = 6 * 60 * 60 * 1000;

let restoreSpies: (() => void) | null = null;

function seedExpiredAndFreshRows(tag: string): { expiredId: string; freshId: string } {
  const db = core.getDbInstance();
  const expiredIso = new Date(Date.now() - 120 * DAY_MS).toISOString();
  const freshIso = new Date(Date.now() - 1 * DAY_MS).toISOString();

  db.prepare(
    "INSERT INTO quota_snapshots (provider, connection_id, window_key, remaining_percentage, created_at) VALUES (?, ?, ?, ?, ?)"
  ).run("openai", `conn-${tag}-old`, "daily", 50, expiredIso);

  db.prepare(
    "INSERT INTO quota_snapshots (provider, connection_id, window_key, remaining_percentage, created_at) VALUES (?, ?, ?, ?, ?)"
  ).run("openai", `conn-${tag}-new`, "daily", 80, freshIso);

  const expiredId = `proxy-${tag}-old`;
  const freshId = `proxy-${tag}-new`;
  const insertProxy = db.prepare(
    "INSERT INTO proxy_logs (id, timestamp, status, proxy_type, proxy_host, proxy_port) VALUES (?, ?, ?, ?, ?, ?)"
  );
  insertProxy.run(expiredId, expiredIso, "ok", "http", "127.0.0.1", 8080);
  insertProxy.run(freshId, freshIso, "ok", "http", "127.0.0.1", 8080);

  return { expiredId, freshId };
}

function setAutoCleanupEnabled(enabled: boolean): void {
  const db = core.getDbInstance();
  db.prepare("INSERT OR REPLACE INTO key_value (namespace, key, value) VALUES (?, ?, ?)").run(
    "databaseSettings",
    "retention.autoCleanupEnabled",
    JSON.stringify(enabled)
  );
}

/**
 * Drain pending async microtasks/dynamic imports via setImmediate without advancing
 * mocked setTimeout / setInterval timers.
 */
async function flushAsyncPass(turns = 10): Promise<void> {
  for (let i = 0; i < turns; i++) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

test.beforeEach(() => {
  stopCleanupScheduler();
  const db = core.getDbInstance();
  db.exec("DELETE FROM quota_snapshots");
  db.exec("DELETE FROM proxy_logs");
  db.prepare(
    "DELETE FROM key_value WHERE namespace = 'databaseSettings' AND key = 'retention.autoCleanupEnabled'"
  ).run();
});

test.afterEach(() => {
  stopCleanupScheduler();
  if (restoreSpies) {
    restoreSpies();
    restoreSpies = null;
  }
});

test.after(() => {
  stopCleanupScheduler();
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
});

test("#20 startup and periodic cleanup passes delete expired rows deterministically and NEVER run db.exec(VACUUM)", async (t) => {
  const db = core.getDbInstance();
  const origExec = db.exec.bind(db);
  const execCalls: string[] = [];

  db.exec = ((sql: string) => {
    execCalls.push(sql);
    return origExec(sql);
  }) as typeof db.exec;

  restoreSpies = () => {
    db.exec = origExec;
  };

  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  try {
    seedExpiredAndFreshRows("startup");

    startCleanupScheduler();

    // Advance startup timer (30s) and drain async cleanup pass.
    t.mock.timers.tick(DEFAULT_STARTUP_DELAY_MS);
    await flushAsyncPass();

    assert.equal(
      (db.prepare("SELECT COUNT(*) as cnt FROM quota_snapshots").get() as { cnt: number }).cnt,
      1,
      "startup pass must delete expired quota_snapshots"
    );
    assert.equal(
      (db.prepare("SELECT COUNT(*) as cnt FROM proxy_logs").get() as { cnt: number }).cnt,
      1,
      "startup pass must delete expired proxy_logs"
    );

    // Seed second batch deterministically between startup and initial periodic ticks.
    const expiredIso = new Date(Date.now() - 120 * DAY_MS).toISOString();
    db.prepare(
      "INSERT INTO quota_snapshots (provider, connection_id, window_key, remaining_percentage, created_at) VALUES (?, ?, ?, ?, ?)"
    ).run("anthropic", "conn-periodic-old", "daily", 25, expiredIso);
    db.prepare(
      "INSERT INTO proxy_logs (id, timestamp, status, proxy_type, proxy_host, proxy_port) VALUES (?, ?, ?, ?, ?, ?)"
    ).run("proxy-periodic-old", expiredIso, "ok", "http", "127.0.0.1", 8081);

    // Advance remainder of 4h staggered initial periodic delay.
    t.mock.timers.tick(DEFAULT_INITIAL_PERIODIC_DELAY_MS - DEFAULT_STARTUP_DELAY_MS);
    await flushAsyncPass();

    assert.equal(
      (db.prepare("SELECT COUNT(*) as cnt FROM quota_snapshots").get() as { cnt: number }).cnt,
      1,
      "initial periodic pass must delete expired quota_snapshots"
    );
    assert.equal(
      (db.prepare("SELECT COUNT(*) as cnt FROM proxy_logs").get() as { cnt: number }).cnt,
      1,
      "initial periodic pass must delete expired proxy_logs"
    );

    // Seed third batch and advance one 6h recurring interval.
    db.prepare(
      "INSERT INTO proxy_logs (id, timestamp, status, proxy_type, proxy_host, proxy_port) VALUES (?, ?, ?, ?, ?, ?)"
    ).run("proxy-interval-old", expiredIso, "ok", "http", "127.0.0.1", 8082);

    t.mock.timers.tick(DEFAULT_INTERVAL_MS);
    await flushAsyncPass();

    assert.equal(
      (db.prepare("SELECT COUNT(*) as cnt FROM proxy_logs").get() as { cnt: number }).cnt,
      1,
      "recurring interval pass must delete expired proxy_logs"
    );

    const vacuumCalls = execCalls.filter((sql) => /\bVACUUM\b/i.test(sql));
    assert.deepEqual(vacuumCalls, [], "db.exec must never be called with VACUUM");
  } finally {
    stopCleanupScheduler();
    t.mock.timers.reset();
  }
});

test("#20 DELETE FROM proxy_logs WHERE timestamp < ? is prepared and executed ONCE per scheduled pass", async (t) => {
  const db = core.getDbInstance();
  const origPrepare = db.prepare.bind(db);

  let proxyDeletePrepares = 0;
  let proxyDeleteRuns = 0;

  db.prepare = ((sql: string) => {
    const stmt = origPrepare(sql);
    if (sql.includes("DELETE FROM proxy_logs WHERE timestamp < ?")) {
      proxyDeletePrepares++;
      const origRun = stmt.run.bind(stmt);
      stmt.run = ((...args: unknown[]) => {
        proxyDeleteRuns++;
        return origRun(...args);
      }) as typeof stmt.run;
    }
    return stmt;
  }) as typeof db.prepare;

  restoreSpies = () => {
    db.prepare = origPrepare;
  };

  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  try {
    seedExpiredAndFreshRows("once");

    startCleanupScheduler({
      startupDelayMs: 50,
      initialPeriodicDelayMs: 10_000,
      intervalMs: 10_000,
    });

    t.mock.timers.tick(50);
    await flushAsyncPass();

    assert.equal(proxyDeletePrepares, 1, "proxy_logs DELETE must be prepared once per pass");
    assert.equal(proxyDeleteRuns, 1, "proxy_logs DELETE must be executed once per pass");
  } finally {
    stopCleanupScheduler();
    t.mock.timers.reset();
  }
});

test("#20 preserves single proxy_logs pruning per pass when retention.autoCleanupEnabled is false", async (t) => {
  const db = core.getDbInstance();
  const origPrepare = db.prepare.bind(db);
  const origExec = db.exec.bind(db);

  let proxyDeleteRuns = 0;
  const execCalls: string[] = [];

  db.prepare = ((sql: string) => {
    const stmt = origPrepare(sql);
    if (sql.includes("DELETE FROM proxy_logs WHERE timestamp < ?")) {
      const origRun = stmt.run.bind(stmt);
      stmt.run = ((...args: unknown[]) => {
        proxyDeleteRuns++;
        return origRun(...args);
      }) as typeof stmt.run;
    }
    return stmt;
  }) as typeof db.prepare;

  db.exec = ((sql: string) => {
    execCalls.push(sql);
    return origExec(sql);
  }) as typeof db.exec;

  restoreSpies = () => {
    db.prepare = origPrepare;
    db.exec = origExec;
  };

  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  try {
    setAutoCleanupEnabled(false);
    seedExpiredAndFreshRows("disabled");

    startCleanupScheduler({
      startupDelayMs: 50,
      initialPeriodicDelayMs: 10_000,
      intervalMs: 10_000,
    });

    t.mock.timers.tick(50);
    await flushAsyncPass();

    assert.equal(
      proxyDeleteRuns,
      1,
      "proxy_logs cleanup must still run once when autoCleanupEnabled is false"
    );
    assert.equal(
      (db.prepare("SELECT COUNT(*) as cnt FROM proxy_logs").get() as { cnt: number }).cnt,
      1,
      "expired proxy_logs row must be deleted even when general autoCleanupEnabled is false"
    );
    assert.equal(
      (db.prepare("SELECT COUNT(*) as cnt FROM quota_snapshots").get() as { cnt: number }).cnt,
      2,
      "general quota_snapshots cleanup must remain skipped when autoCleanupEnabled is false"
    );
    assert.equal(
      execCalls.some((sql) => /\bVACUUM\b/i.test(sql)),
      false,
      "must never execute full VACUUM"
    );
  } finally {
    stopCleanupScheduler();
    t.mock.timers.reset();
  }
});

test("#20 invokes bounded incremental_vacuum(200) only when auto_vacuum === 2", async (t) => {
  const db = core.getDbInstance();
  const origPragma = db.pragma.bind(db);
  const origExec = db.exec.bind(db);

  let mockedAutoVacuum = 2;
  const pragmaCalls: string[] = [];
  const execCalls: string[] = [];

  db.pragma = ((sql: string, options?: unknown) => {
    pragmaCalls.push(sql);
    if (sql === "auto_vacuum") {
      return mockedAutoVacuum;
    }
    return origPragma(sql, options as never);
  }) as typeof db.pragma;

  db.exec = ((sql: string) => {
    execCalls.push(sql);
    return origExec(sql);
  }) as typeof db.exec;

  restoreSpies = () => {
    db.pragma = origPragma;
    db.exec = origExec;
  };

  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  try {
    // Case 1: auto_vacuum === 2 (INCREMENTAL) -> incremental_vacuum(200) called
    seedExpiredAndFreshRows("inc-on");
    startCleanupScheduler({
      startupDelayMs: 50,
      initialPeriodicDelayMs: 10_000,
      intervalMs: 10_000,
    });

    t.mock.timers.tick(50);
    await flushAsyncPass();
    stopCleanupScheduler();

    assert.equal(
      pragmaCalls.includes("incremental_vacuum(200)"),
      true,
      "must invoke incremental_vacuum(200) when auto_vacuum === 2"
    );
    assert.equal(
      execCalls.some((sql) => /\bVACUUM\b/i.test(sql)),
      false,
      "must never execute full VACUUM"
    );

    // Case 2: auto_vacuum === 0 (NONE) -> incremental_vacuum NOT called
    pragmaCalls.length = 0;
    mockedAutoVacuum = 0;
    seedExpiredAndFreshRows("inc-off");

    startCleanupScheduler({
      startupDelayMs: 50,
      initialPeriodicDelayMs: 10_000,
      intervalMs: 10_000,
    });

    t.mock.timers.tick(50);
    await flushAsyncPass();
    stopCleanupScheduler();

    assert.equal(
      pragmaCalls.includes("auto_vacuum"),
      true,
      "must inspect auto_vacuum pragma after deletions"
    );
    assert.equal(
      pragmaCalls.some((sql) => sql.startsWith("incremental_vacuum")),
      false,
      "must not run incremental_vacuum when auto_vacuum !== 2"
    );
  } finally {
    stopCleanupScheduler();
    t.mock.timers.reset();
  }
});

test("#20 startCleanupScheduler is idempotent and stopCleanupScheduler cancels pending timers", async (t) => {
  const db = core.getDbInstance();
  const origPrepare = db.prepare.bind(db);

  let proxyDeleteRuns = 0;
  db.prepare = ((sql: string) => {
    const stmt = origPrepare(sql);
    if (sql.includes("DELETE FROM proxy_logs WHERE timestamp < ?")) {
      const origRun = stmt.run.bind(stmt);
      stmt.run = ((...args: unknown[]) => {
        proxyDeleteRuns++;
        return origRun(...args);
      }) as typeof stmt.run;
    }
    return stmt;
  }) as typeof db.prepare;

  restoreSpies = () => {
    db.prepare = origPrepare;
  };

  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  try {
    // Idempotency: calling startCleanupScheduler twice arms only one set of timers.
    seedExpiredAndFreshRows("idempotent");
    startCleanupScheduler({
      startupDelayMs: 50,
      initialPeriodicDelayMs: 10_000,
      intervalMs: 10_000,
    });
    startCleanupScheduler({
      startupDelayMs: 50,
      initialPeriodicDelayMs: 10_000,
      intervalMs: 10_000,
    });

    t.mock.timers.tick(50);
    await flushAsyncPass();
    assert.equal(proxyDeleteRuns, 1, "second startCleanupScheduler call must be a no-op");
    stopCleanupScheduler();

    // Cancellation: stopCleanupScheduler cancels both pending startup and periodic timers.
    proxyDeleteRuns = 0;
    db.exec("DELETE FROM quota_snapshots");
    db.exec("DELETE FROM proxy_logs");
    seedExpiredAndFreshRows("cancel");

    startCleanupScheduler({
      startupDelayMs: 40,
      initialPeriodicDelayMs: 60,
      intervalMs: 60,
    });
    stopCleanupScheduler();

    t.mock.timers.tick(500);
    await flushAsyncPass();
    assert.equal(proxyDeleteRuns, 0, "stopped scheduler must not fire startup or periodic pass");
    const remainingProxy = (
      db.prepare("SELECT COUNT(*) as cnt FROM proxy_logs").get() as { cnt: number }
    ).cnt;
    assert.equal(remainingProxy, 2, "expired row must remain untouched when scheduler is stopped");
  } finally {
    stopCleanupScheduler();
    t.mock.timers.reset();
  }
});

test("#20 core.ts staggers WAL truncate scheduler and clears both initial and interval timers", () => {
  const corePath = path.join(process.cwd(), "src/lib/db/core.ts");
  const source = fs.readFileSync(corePath, "utf8");

  assert.match(
    source,
    /const WAL_TRUNCATE_INITIAL_STAGGER_MS\s*=\s*2\s*\*\s*60\s*\*\s*60\s*\*\s*1000/,
    "core.ts must define a 2-hour initial WAL truncate stagger constant"
  );
  assert.match(
    source,
    /let walTruncateInitialTimer:\s*NodeJS\.Timeout\s*\|\s*null\s*=\s*null;/,
    "core.ts must track walTruncateInitialTimer separately"
  );

  const clearStart = source.indexOf("function clearWalTruncateScheduler");
  assert.notEqual(clearStart, -1, "clearWalTruncateScheduler must exist");
  const clearBody = source.slice(clearStart, clearStart + 350);
  assert.match(clearBody, /clearTimeout\(walTruncateInitialTimer\)/);
  assert.match(clearBody, /clearInterval\(walTruncateTimer\)/);

  const startFn = source.indexOf("function startWalTruncateScheduler");
  assert.notEqual(startFn, -1, "startWalTruncateScheduler must exist");
  const startBody = source.slice(startFn, startFn + 1400);
  assert.match(startBody, /walTruncateInitialTimer\s*=\s*setTimeout\(/);
  assert.match(startBody, /walTruncateTimer\s*=\s*setInterval\(/);
});
