import assert from "node:assert/strict";
import test from "node:test";
import {
  computeUsageRowCost,
  computeUsageRowStandardCost,
  computeUsageSavingsTokens,
} from "../../src/lib/usage/analyticsPricing.ts";
import { buildApiKeyTotals, buildApiKeyUsage } from "../../src/lib/usage/analyticsApiKeys.ts";

const row = {
  provider: "fixture",
  model: "fixture-model",
  promptTokens: 100,
  completionTokens: 10,
  cacheReadTokens: 60,
};
const pricing = { marker: 7 };
const calculate = (resolved: Record<string, unknown>, tokens: Record<string, number>) => {
  assert.equal(tokens.input, 100);
  assert.equal(tokens.cacheRead, 60);
  return Number(resolved.marker);
};

test("analytics pricing extraction retains provider fallback order", { timeout: 1000 }, () => {
  const identity = (m: string) => m;
  assert.equal(
    computeUsageRowCost(row, { fixture: { "fixture-model": pricing } }, {}, identity, calculate),
    7
  );
  // ID -> alias
  assert.equal(
    computeUsageRowCost(
      row,
      { alias: { "fixture-model": pricing } },
      { fixture: "alias" },
      identity,
      calculate
    ),
    7
  );
  // alias -> ID (reverse search)
  assert.equal(
    computeUsageRowCost(
      { ...row, provider: "shared" },
      { second: { "fixture-model": pricing } },
      { first: "shared", second: "shared" },
      identity,
      calculate
    ),
    7
  );
  // regional suffix
  assert.equal(
    computeUsageRowCost(
      { ...row, provider: "fixture-cn" },
      { fixture: { "fixture-model": pricing } },
      {},
      identity,
      calculate
    ),
    7
  );
  // global model fallback across providers
  assert.equal(
    computeUsageRowCost(row, { other: { "fixture-model": pricing } }, {}, identity, calculate),
    7
  );
  // :free never falls back to a fuzzy price
  assert.equal(
    computeUsageRowCost(
      { ...row, model: "fixture-model:free" },
      { fixture: { "fixture-model": pricing } },
      {},
      identity,
      calculate
    ),
    0
  );
  // fuzzy last-resort match for historical names
  assert.equal(
    computeUsageRowCost(
      { ...row, model: "fixture" },
      { fixture: { "fixture-model": pricing } },
      {},
      identity,
      calculate
    ),
    7
  );
  assert.equal(computeUsageRowCost({ ...row, provider: "" }, {}, {}, identity, calculate), 0);
});

test("standard-tier comparison reprices the same row as standard", { timeout: 1000 }, () => {
  const tiers: unknown[] = [];
  const byTier = (_p: Record<string, unknown>, _t: unknown, options?: Record<string, unknown>) => {
    tiers.push(options?.serviceTier);
    return options?.serviceTier === "flex" ? 0.02 : 0.04;
  };
  const flexRow = { ...row, serviceTier: "flex" };
  const prices = { fixture: { "fixture-model": pricing } };
  assert.equal(
    computeUsageRowCost(flexRow, prices, {}, (m) => m, byTier),
    0.02
  );
  assert.equal(
    computeUsageRowStandardCost(flexRow, prices, {}, (m) => m, byTier),
    0.04
  );
  assert.deepEqual(tiers, ["flex", "standard"]);
  const savings = computeUsageSavingsTokens(
    { ...flexRow, totalTokens: 100 },
    "flex",
    (_p, _m, t) => (t === "flex" ? 0.5 : 1)
  );
  assert.equal(savings, 50);
});

test("api key helpers keep id-less legacy rows out of totals", { timeout: 1000 }, () => {
  const base = { provider: "fixture", model: "m", serviceTier: "standard" };
  const tokens = { cacheReadTokens: 0, cacheCreationTokens: 0, reasoningTokens: 0 };
  const totals = buildApiKeyTotals(
    [
      {
        ...base,
        ...tokens,
        apiKeyId: "k1",
        apiKeyName: "Key",
        requests: 2,
        promptTokens: 1,
        completionTokens: 1,
        lastUsed: "2026-01-01",
      },
      {
        ...base,
        ...tokens,
        apiKeyId: null,
        apiKeyName: "Key",
        requests: 9,
        promptTokens: 1,
        completionTokens: 1,
        lastUsed: "2026-02-01",
      },
    ],
    [{ id: "k1", name: "Key" }],
    () => 0.5
  );
  assert.deepEqual(totals, [
    { apiKeyId: "k1", apiKeyName: "Key", requests: 2, cost: 0.5, lastUsed: "2026-02-01" },
  ]);
  const usage = buildApiKeyUsage(
    [
      {
        ...base,
        ...tokens,
        apiKeyId: "k1",
        apiKeyGroupKey: "k1",
        requests: 1,
        promptTokens: 3,
        completionTokens: 2,
        totalTokens: 5,
      },
    ],
    new Map([["id:k1", { latestName: "Old", aliases: new Set(["Old"]) }]]),
    new Map([["k1", "Current"]]),
    () => 0.25
  );
  assert.equal(usage[0].apiKey, "Current (k1)");
  assert.deepEqual(usage[0].historicalApiKeyNames, ["Old"]);
  assert.equal(usage[0].totalTokens, 5);
  assert.equal(usage[0].cost, 0.25);
});
