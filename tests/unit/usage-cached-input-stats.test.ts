import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const data = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-cached-input-"));
process.env.DATA_DIR = data;
process.env.APP_LOG_TO_FILE = "false";
const core = await import("../../src/lib/db/core.ts");
const { saveRequestUsage } = await import("../../src/lib/usage/usageHistory.ts");
const { getUsageStats } = await import("../../src/lib/usage/usageStats.ts");
const { getCachedInputAnalytics } = await import("../../src/lib/db/cachedInputAnalytics.ts");
const analyticsOptions = {
  sinceIso: null,
  untilIso: null,
  rawCutoffDate: "2020-02-01",
  apiKeyWhere: "",
  apiKeyParams: {},
};

test.after(async () => {
  await (await import("../../src/lib/usage/callLogs.ts")).closeCallLogSaves(5_000);
  core.resetDbInstance();
  fs.rmSync(data, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test(
  "usage stats expose recorded cached input without adding it twice",
  { timeout: 5_000 },
  async () => {
    await saveRequestUsage({
      provider: "fixture-provider",
      model: "vendor/Fixture-Model",
      connectionId: "fixture-account",
      apiKeyId: "fixture-key",
      apiKeyName: "Fixture key",
      tokens: { input: 100, output: 10, cacheRead: 60, cacheCreation: 20 },
      success: true,
      status: "success",
      timestamp: new Date().toISOString(),
    });
    const result = await getUsageStats();
    assert.equal(result.totalPromptTokens, 100);
    assert.equal(result.totalCompletionTokens, 10);
    assert.equal(result.totalCachedInputTokens, 60);
    assert.equal(result.totalCachedInputTokensComplete, true);
    const analytics = getCachedInputAnalytics(analyticsOptions, (model) =>
      model.split("/").at(-1)!
    );
    assert.equal(analytics.byModel[0].model, "fixture-model");
    assert.equal(analytics.summary.cachedInputTokens, 60);
    assert.equal(analytics.byModel[0].cachedInputTokens, 60);
    assert.equal(analytics.summary.cachedInputTokensComplete, true);
    const route = await import("../../src/app/api/usage/analytics/route.ts");
    const response = await route.GET(new Request("http://localhost/api/usage/analytics?range=all"));
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.summary.promptTokens, 100);
    assert.equal(body.summary.cachedInputTokens, 60);
    assert.equal(body.summary.cachedInputTokensComplete, true);
    assert.equal(body.byModel[0].model, "fixture-model");
    assert.equal(body.byModel[0].cachedInputTokens, 60);
    for (const breakdown of [
      result.byProvider,
      result.byModel,
      result.byAccount,
      result.byApiKey,
    ]) {
      assert.equal(Object.values(breakdown)[0].cachedInputTokens, 60);
    }
  }
);

test(
  "new archives retain cached counts while old archives remain explicitly incomplete",
  { timeout: 5_000 },
  async () => {
    const { rollupUsageHistoryBeforeDate } =
      await import("../../src/lib/usage/aggregateHistory.ts");
    const { getUserDatabaseSettings, updateDatabaseSettings } =
      await import("../../src/lib/db/databaseSettings.ts");
    await saveRequestUsage({
      provider: "archive-fixture",
      model: "archive-model",
      tokens: { input: 200, output: 20, cacheRead: 80 },
      success: true,
      status: "success",
      timestamp: "2020-01-02T12:00:00.000Z",
    });
    const rolled = await rollupUsageHistoryBeforeDate("2020-02-01");
    assert.equal(rolled.errors, 0);
    const settings = getUserDatabaseSettings();
    updateDatabaseSettings({ aggregation: { ...settings.aggregation, enabled: true } });
    const db = core.getDbInstance();
    db.prepare("DELETE FROM usage_history WHERE timestamp < ?").run("2020-02-01");
    let stats = await getUsageStats();
    assert.equal(stats.byProvider["archive-fixture"].promptTokens, 200);
    assert.equal(stats.byProvider["archive-fixture"].cachedInputTokens, 80);
    assert.equal(stats.byProvider["archive-fixture"].cachedInputTokensComplete, true);
    // Archives carry no account/key identity, so those breakdowns are partial.
    assert.equal(Object.values(stats.byAccount)[0].cachedInputTokensComplete, false);
    assert.equal(Object.values(stats.byApiKey)[0].cachedInputTokensComplete, false);
    db.prepare(
      "INSERT INTO daily_usage_summary (provider,model,date,total_requests,total_input_tokens,total_output_tokens,total_cost) VALUES ('legacy-fixture','legacy-model','2020-01-01',1,100,10,0)"
    ).run();
    stats = await getUsageStats();
    assert.equal(stats.byProvider["legacy-fixture"].cachedInputTokens, null);
    assert.equal(stats.byProvider["legacy-fixture"].cachedInputTokensComplete, false);
    assert.equal(stats.totalCachedInputTokens, 140);
    assert.equal(stats.totalCachedInputTokensComplete, false);
    const analytics = getCachedInputAnalytics(analyticsOptions);
    assert.equal(analytics.summary.cachedInputTokens, 140);
    assert.equal(analytics.summary.cachedInputTokensComplete, false);
    assert.equal(
      analytics.byModel.find((row) => row.model === "legacy-model")?.cachedInputTokens,
      null
    );
    const filtered = getCachedInputAnalytics({
      ...analyticsOptions,
      apiKeyWhere: "api_key_id = @key",
      apiKeyParams: { key: "fixture-key" },
    });
    assert.equal(filtered.summary.cachedInputTokens, 60);
    assert.equal(filtered.summary.cachedInputTokensComplete, false);
  }
);

test(
  "merging raw rows into a legacy archive keeps its cache count unknown",
  { timeout: 5_000 },
  async () => {
    const { rollupUsageHistoryBeforeDate } =
      await import("../../src/lib/usage/aggregateHistory.ts");
    await saveRequestUsage({
      provider: "legacy-fixture",
      model: "legacy-model",
      tokens: { input: 50, output: 5, cacheRead: 30 },
      success: true,
      status: "success",
      timestamp: "2020-01-01T08:00:00.000Z",
    });
    const rolled = await rollupUsageHistoryBeforeDate("2020-02-01");
    assert.equal(rolled.errors, 0);
    const row = core
      .getDbInstance()
      .prepare(
        "SELECT total_input_tokens, total_cache_read_tokens FROM daily_usage_summary WHERE provider='legacy-fixture'"
      )
      .get() as { total_input_tokens: number; total_cache_read_tokens: number | null };
    assert.equal(row.total_input_tokens, 150);
    assert.equal(row.total_cache_read_tokens, null);
    core.getDbInstance().prepare("DELETE FROM usage_history WHERE timestamp < ?").run("2020-02-01");
  }
);

test(
  "quota backfill invalidates cache reads belonging to replaced daily totals",
  { timeout: 5_000 },
  async () => {
    const { rollupDailyUsage } = await import("../../src/lib/usage/aggregateHistory.ts");
    const db = core.getDbInstance();
    const before = await getUsageStats();
    assert.equal(before.byProvider["archive-fixture"].promptTokens, 200);
    assert.equal(before.byProvider["archive-fixture"].cachedInputTokens, 80);
    db.prepare(
      "INSERT INTO quota_snapshots (provider, connection_id, window_key, raw_data, created_at) VALUES (?, ?, ?, ?, ?)"
    ).run(
      "archive-fixture",
      "fixture-account",
      "fixture-window",
      JSON.stringify({ model: "archive-model", input_tokens: 30, output_tokens: 5, cost: 0 }),
      "2020-01-02T12:00:00.000Z"
    );
    const rolled = await rollupDailyUsage("2020-01-02", "2020-01-02");
    assert.equal(rolled.errors, 0);
    assert.equal(rolled.inserted, 1);
    const after = await getUsageStats();
    assert.equal(after.byProvider["archive-fixture"].promptTokens, 30);
    assert.equal(after.byProvider["archive-fixture"].cachedInputTokens, null);
    assert.equal(after.byProvider["archive-fixture"].cachedInputTokensComplete, false);
    const analytics = getCachedInputAnalytics(analyticsOptions);
    assert.equal(
      analytics.byModel.find((row) => row.model === "archive-model")?.cachedInputTokens,
      null
    );
  }
);

test(
  "non-ASCII uppercase model IDs retain per-model cache attribution without cross-colliding",
  { timeout: 5_000 },
  async () => {
    const now = new Date().toISOString();
    await saveRequestUsage({
      provider: "unicode-fixture",
      model: "VendorA/Élite",
      tokens: { input: 100, output: 10, cacheRead: 40 },
      success: true,
      status: "success",
      timestamp: now,
    });
    await saveRequestUsage({
      provider: "unicode-fixture",
      model: "vendora/Élite",
      tokens: { input: 20, output: 2, cacheRead: 10 },
      success: true,
      status: "success",
      timestamp: now,
    });
    await saveRequestUsage({
      provider: "unicode-fixture",
      model: "vendor/élite",
      tokens: { input: 80, output: 8, cacheRead: 20 },
      success: true,
      status: "success",
      timestamp: now,
    });

    const analytics = getCachedInputAnalytics(analyticsOptions, (model) =>
      model.split("/").at(-1)!
    );
    const upperDirect = analytics.byModel.find((row) => row.model === "Élite");
    const lowerDirect = analytics.byModel.find((row) => row.model === "élite");
    assert.equal(upperDirect?.cachedInputTokens, 50);
    assert.equal(upperDirect?.cachedInputTokensComplete, true);
    assert.equal(lowerDirect?.cachedInputTokens, 20);
    assert.equal(lowerDirect?.cachedInputTokensComplete, true);

    const route = await import("../../src/app/api/usage/analytics/route.ts");
    const response = await route.GET(new Request("http://localhost/api/usage/analytics?range=all"));
    assert.equal(response.status, 200);
    const body = await response.json();
    const upperRow = body.byModel.find((row: { model: string }) => row.model === "Élite");
    const lowerRow = body.byModel.find((row: { model: string }) => row.model === "élite");
    assert.equal(upperRow?.promptTokens, 120);
    assert.equal(upperRow?.cachedInputTokens, 50);
    assert.equal(upperRow?.cachedInputTokensComplete, true);
    assert.equal(lowerRow?.promptTokens, 80);
    assert.equal(lowerRow?.cachedInputTokens, 20);
    assert.equal(lowerRow?.cachedInputTokensComplete, true);
  }
);
