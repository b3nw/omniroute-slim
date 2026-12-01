/**
 * Regression guard: hot request paths (embedding combos, audio transcription combos,
 * and cache-config reads) must never invoke `getDatabaseSettings()`, which runs
 * synchronous `PRAGMA quick_check` and full `dbstat` / `SELECT COUNT(*)` table scans
 * across `storage.sqlite` and freezes the Node.js event loop for seconds on large DBs.
 */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-no-quickcheck-"));
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.DISABLE_SQLITE_AUTO_BACKUP = "true";

const { getDbInstance, resetDbInstance } = await import("../../src/lib/db/core.ts");
const { createCombo } = await import("../../src/lib/db/combos.ts");
const { createEmbeddingResponse } = await import("../../src/lib/embeddings/service.ts");
const audioTranscriptionsRoute = await import(
  "../../src/app/api/v1/audio/transcriptions/route.ts"
);
const cacheConfigRoute = await import("../../src/app/api/settings/cache-config/route.ts");

function spyForbiddenDbDiagnostics() {
  const db = getDbInstance() as unknown as {
    pragma: (...args: unknown[]) => unknown;
    prepare: (...args: unknown[]) => unknown;
  };
  const origPragma = db.pragma.bind(db);
  const origPrepare = db.prepare.bind(db);
  const violations: string[] = [];

  db.pragma = (...args: unknown[]) => {
    const first = String(args[0] ?? "");
    if (/quick_check|integrity_check/i.test(first)) {
      violations.push(`pragma:${first}`);
    }
    return origPragma(...args);
  };
  db.prepare = (...args: unknown[]) => {
    const sql = String(args[0] ?? "");
    if (/\bdbstat\b/i.test(sql)) {
      violations.push(`prepare:${sql}`);
    }
    return origPrepare(...args);
  };

  return {
    violations,
    restore() {
      db.pragma = origPragma;
      db.prepare = origPrepare;
    },
  };
}

test.after(() => {
  resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
});

test("createEmbeddingResponse combo dispatch never runs PRAGMA quick_check or dbstat", async () => {
  await createCombo({
    name: "embed-no-quickcheck",
    strategy: "priority",
    models: ["openai/text-embedding-3-small"],
  });

  const spy = spyForbiddenDbDiagnostics();
  try {
    const response = await createEmbeddingResponse({
      model: "embed-no-quickcheck",
      input: "hello world",
    });
    // No credentials configured in throwaway DB -> fails fast without hitting upstream
    assert.ok(response.status >= 400);
    assert.deepEqual(spy.violations, []);
  } finally {
    spy.restore();
  }
});

test("POST /v1/audio/transcriptions combo dispatch never runs PRAGMA quick_check or dbstat", async () => {
  await createCombo({
    name: "audio-no-quickcheck",
    strategy: "priority",
    models: ["openai/whisper-1"],
  });

  const spy = spyForbiddenDbDiagnostics();
  try {
    const formData = new FormData();
    formData.set("model", "audio-no-quickcheck");
    formData.set("file", new Blob(["fake"], { type: "audio/wav" }), "clip.wav");
    const request = new Request("http://localhost/v1/audio/transcriptions", {
      method: "POST",
      body: formData,
    });
    const response = await audioTranscriptionsRoute.POST(request);
    assert.ok(response.status >= 400);
    assert.deepEqual(spy.violations, []);
  } finally {
    spy.restore();
  }
});

test("GET /api/settings/cache-config never runs PRAGMA quick_check or dbstat", async () => {
  const spy = spyForbiddenDbDiagnostics();
  try {
    const request = new Request("http://localhost/api/settings/cache-config", { method: "GET" });
    const response = await cacheConfigRoute.GET(request as never);
    assert.equal(response.status, 200);
    assert.deepEqual(spy.violations, []);
  } finally {
    spy.restore();
  }
});
