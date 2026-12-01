import assert from "node:assert/strict";
import { after, test } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cache-write-persistence-"));
process.env.DATA_DIR = dir;
const { getDbInstance, resetDbInstance } = await import("../../src/lib/db/core.ts");
const { saveCallLog, getCallLogs } = await import("../../src/lib/usage/callLogs.ts");
const { buildCacheHealthResponse } = await import("../../src/lib/usage/cacheHealth.ts");
const { updatePricing } = await import("../../src/lib/db/settings/pricing.ts");
after(() => {
  resetDbInstance();
  fs.rmSync(dir, { recursive: true, force: true });
});

test("tier usage survives the real log sink and management/cache-health projections", async () => {
  await saveCallLog({
    id: "synthetic-tiers",
    status: 200,
    provider: "anthropic",
    model: "synthetic-model",
    tokens: {
      prompt_tokens: 110,
      completion_tokens: 2,
      cache_creation_input_tokens: 100,
      cache_creation: { ephemeral_5m_input_tokens: 30, ephemeral_1h_input_tokens: 70 },
    },
  });
  const [row] = await getCallLogs({ limit: 1 });
  assert.deepEqual(row.cacheWriteUsage, {
    total: 100,
    fiveMinute: 30,
    oneHour: 70,
    unknown: 0,
    status: "reported",
  });
  const summary = buildCacheHealthResponse({ range: "1h" });
  assert.equal(summary.cacheWrite5mTotal, 30);
  assert.equal(summary.cacheWrite1hTotal, 70);
  assert.equal(summary.cacheWriteUnknownTotal, 0);
  const db = getDbInstance();
  db.prepare(
    "INSERT INTO call_logs (id,timestamp,status,model,tokens_cache_creation) VALUES (?, ?, 200, ?, 50)"
  ).run("synthetic-legacy", new Date().toISOString(), "synthetic-model");
  const legacy = (await getCallLogs({ limit: 10 })).find((r) => r.id === "synthetic-legacy");
  assert.equal(legacy?.cacheWriteUsage.status, "unknown");
  assert.equal(buildCacheHealthResponse({ range: "1h" }).cacheWriteUnknownTotal, 50);
});

test("Cache Health counts tier-only and rejected receipts that have no aggregate counter", async () => {
  getDbInstance().prepare("DELETE FROM call_logs").run();
  await saveCallLog({
    id: "synthetic-tier-only",
    status: 200,
    provider: "anthropic",
    model: "synthetic-model",
    tokens: {
      prompt_tokens: 40,
      completion_tokens: 2,
      cache_creation: { ephemeral_5m_input_tokens: 30 },
    },
  });
  await saveCallLog({
    id: "synthetic-rejected",
    status: 200,
    provider: "anthropic",
    model: "synthetic-model",
    tokens: { prompt_tokens: 40, completion_tokens: 2, cache_creation_input_tokens: -5 },
  });
  // A receipt with no cache evidence at all stores the "unknown" status and stays out.
  await saveCallLog({
    id: "synthetic-no-cache",
    status: 200,
    provider: "anthropic",
    model: "synthetic-model",
    tokens: { prompt_tokens: 40, completion_tokens: 2 },
  });
  const summary = buildCacheHealthResponse({ range: "1h" });
  assert.equal(summary.totalCalls, 2);
  assert.equal(summary.cacheWrite5mTotal, 30);
  assert.equal(summary.cacheWriteInvalidCalls, 1);
});

test("the diagnostic price snapshot is stored with the call-log row", async () => {
  // The earlier partial row has 30 known unpriced writes; check this row alone.
  getDbInstance().prepare("DELETE FROM call_logs").run();
  await updatePricing({
    anthropic: { "claude-synthetic": { input: 1, output: 2, cache_creation: 1.25 } },
  });
  await saveCallLog({
    id: "synthetic-priced",
    status: 200,
    provider: "anthropic",
    model: "claude-synthetic",
    tokens: {
      prompt_tokens: 110,
      completion_tokens: 2,
      cache_creation_input_tokens: 100,
      cache_creation: { ephemeral_5m_input_tokens: 30, ephemeral_1h_input_tokens: 70 },
    },
  });
  const stored = (await getCallLogs({ limit: 10 })).find((row) => row.id === "synthetic-priced");
  assert.ok(stored);
  assert.ok(Math.abs(stored.cacheWriteEstimate.knownTierCostUsd! - 0.0001775) < 1e-12);
  assert.equal(stored.cacheWriteEstimate.pricedTokens, 100);
  assert.equal(buildCacheHealthResponse({ range: "1h" }).cacheWriteUnpricedTotal, 0);
});
