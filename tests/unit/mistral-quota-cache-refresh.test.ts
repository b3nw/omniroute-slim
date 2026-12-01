import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// fetchAndPersistProviderLimits is DB-backed: DATA_DIR must be set before the modules
// that (transitively) load the SQLite core are imported.
const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-mistral-refresh-"));
process.env.DATA_DIR = TEST_DATA_DIR;

const mistral = await import("../../open-sse/services/usage/mistral.ts");
const usage = await import("../../open-sse/services/usage.ts");
const { toProviderLimitsCacheEntry, mergeProviderLimitsCacheEntry } =
  await import("../../src/lib/usage/providerLimitsCache.ts");
const providerLimits = await import("../../src/lib/usage/providerLimits.ts");
const limitsDb = await import("../../src/lib/db/providerLimits.ts");
const providersDb = await import("../../src/lib/db/providers.ts");
const core = await import("../../src/lib/db/core.ts");
const quotaCache = await import("../../src/domain/quotaCache.ts");

const { MISTRAL_BUDGET_URL, MISTRAL_SUBSCRIPTION_URL, getMistralUsage } = mistral;

type MistralUsageResult = Awaited<ReturnType<typeof getMistralUsage>>;
type Responder = () => Response;
type JsonRecord = Record<string, unknown>;

const KEY = "sk-mistral-refresh-key-0001";
const originalFetch = globalThis.fetch;
const MSG_503 = "Mistral billing API unavailable (HTTP 503).";

let budgetCalls = 0;

test.beforeEach(() => {
  mistral.resetMistralUsageCacheForTests();
  budgetCalls = 0;
});

test.afterEach(() => {
  globalThis.fetch = originalFetch;
});

test.after(() => {
  quotaCache.stopBackgroundRefresh();
  quotaCache.__clearForTests();
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function json(body: JsonRecord, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function mockMistral(budget: Responder, subscription: Responder) {
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url === MISTRAL_BUDGET_URL) {
      budgetCalls += 1;
      return budget();
    }
    if (url === MISTRAL_SUBSCRIPTION_URL) return subscription();
    return new Response(null, { status: 404 });
  }) as typeof fetch;
}

function pool(usagePct: number, initial: number, currency: string | null = "USD") {
  return {
    usage_percentage: usagePct,
    initial_budget: initial,
    currency,
    reset_at: "2026-12-01T00:00:00Z",
    payg_enabled: false,
  };
}

function sub(planName: string, extra: JsonRecord = {}) {
  return { plan_name: planName, payg_enabled: false, vibe_payg_enabled: false, ...extra };
}

const proBudget = (pct: number) => () =>
  json({ vibe_budget: pool(pct, 150), api_budget: pool(1, 15) });
const proSub = () => json(sub("INDIVIDUAL"));
const proPaygSub = () => json(sub("INDIVIDUAL", { payg_enabled: true }));
const zeroBudget = () => json({ vibe_budget: pool(0, 0, null), api_budget: pool(0, 0, null) });

function conn(): JsonRecord {
  return { id: "conn-mistral-refresh", provider: "mistral", apiKey: KEY };
}

const vibeUsed = (result: { quotas?: unknown } | null | undefined) =>
  (result?.quotas as Record<string, { used?: number }> | null | undefined)?.vibe_monthly?.used;

// ── R1-P2-1: transient failures keep the cache; real zero allowance replaces it ──

const TRANSIENT: Array<[string, Responder]> = [
  ["HTTP 503", () => json({}, 503)],
  ["HTTP 429", () => json({}, 429)],
  [
    "timeout",
    () => {
      throw new DOMException("The operation was aborted.", "TimeoutError");
    },
  ],
];

for (const [label, failure] of TRANSIENT) {
  test(`${label} on a forced refresh omits quotas so the merge keeps prior budgets`, async () => {
    mockMistral(proBudget(20), () => json(sub("EDU")));
    const first = await getMistralUsage(conn());
    const previous = toProviderLimitsCacheEntry(first, "manual");
    assert.deepEqual(Object.keys(previous.quotas ?? {}), ["vibe_monthly", "api_monthly"]);

    mockMistral(failure, () => json(sub("EDU")));
    const failResult = await getMistralUsage(conn(), { forceRefresh: true });
    assert.equal(budgetCalls, 2, "forced refresh reached /budget");
    assert.equal(failResult.quotas, undefined);
    assert.equal("quotas" in failResult, false);
    assert.match(failResult.message ?? "", /unavailable/);

    const nextEntry = toProviderLimitsCacheEntry(failResult, "manual");
    assert.equal(nextEntry.quotas, null);
    assert.equal(mergeProviderLimitsCacheEntry("mistral", nextEntry, previous), previous);
  });
}

for (const [status, plan] of [
  [403, "Mistral Team"],
  [401, null],
] as const) {
  test(`first-fetch ${status} has no quotas, a message, and plan ${plan}`, async () => {
    mockMistral(
      () => json({}, status),
      () => json(sub("TEAM"))
    );
    const result = await getMistralUsage(conn(), { forceRefresh: true });
    assert.equal(result.quotas, undefined);
    assert.equal(result.plan, plan ?? undefined);
    const entry = toProviderLimitsCacheEntry(result, "manual");
    assert.equal(entry.quotas, null);
    assert.equal(entry.plan, plan);
    assert.ok(entry.message);
    assert.equal(mergeProviderLimitsCacheEntry("mistral", entry, null), entry);
  });
}

for (const [label, subscription, plan] of [
  ["Free", () => json(sub("FREE")), "Mistral Free"],
  ["PAYG", () => json(sub("FREE", { payg_enabled: true })), "Mistral PAYG"],
] as const) {
  test(`genuine 200 ${label} zero allowance replaces stale monthly bars`, async () => {
    mockMistral(proBudget(20), proSub);
    const previous = toProviderLimitsCacheEntry(await getMistralUsage(conn()), "manual");

    mockMistral(zeroBudget, subscription);
    const zeroResult = await getMistralUsage(conn(), { forceRefresh: true });
    assert.equal(zeroResult.plan, plan);
    assert.deepEqual(zeroResult.quotas, {});
    const zeroEntry = toProviderLimitsCacheEntry(zeroResult, "manual");
    assert.deepEqual(zeroEntry.quotas, {});
    assert.equal(mergeProviderLimitsCacheEntry("mistral", zeroEntry, previous), zeroEntry);
  });
}

// ── R1-P2-2: forceRefresh is honored through getUsageForProvider ──────────────

test("getUsageForProvider honors forceRefresh and never caches a failure", async () => {
  const get = async (options?: { forceRefresh?: boolean }) =>
    (await usage.getUsageForProvider(conn(), options)) as MistralUsageResult;

  mockMistral(proBudget(20), proSub);
  const first = await get({ forceRefresh: false });
  assert.equal(budgetCalls, 1);
  assert.equal(vibeUsed(first), 30);
  assert.equal(first.plan, "Mistral Pro");

  assert.equal(vibeUsed(await get()), 30);
  assert.equal(vibeUsed(await get({ forceRefresh: false })), 30);
  assert.equal(budgetCalls, 1, "unforced calls within 60s are cache hits");

  mockMistral(proBudget(30), proPaygSub);
  const forced = await get({ forceRefresh: true });
  assert.equal(budgetCalls, 2, "forceRefresh bypasses the 60s cache");
  assert.equal(vibeUsed(forced), 45);
  assert.equal(forced.plan, "Mistral Pro (PAYG)");

  const cached = await get();
  assert.equal(budgetCalls, 2);
  assert.equal(vibeUsed(cached), 45);
  assert.equal(cached.plan, "Mistral Pro (PAYG)");

  mockMistral(() => json({}, 503), proPaygSub);
  const failed = await get({ forceRefresh: true });
  assert.equal(budgetCalls, 3);
  assert.equal(failed.quotas, undefined);
  assert.equal(failed.message, MSG_503);
  const after = await get();
  assert.equal(budgetCalls, 3, "failure did not poison the cache");
  assert.equal(vibeUsed(after), 45);
});

// ── End-to-end manual refresh through the persisted Provider Limits cache ──────

test("manual fetchAndPersistProviderLimits refreshes, keeps on 503, replaces on Free", async () => {
  const { id } = (await providersDb.createProviderConnection({
    provider: "mistral",
    authType: "apikey",
    name: "mistral-refresh",
    apiKey: KEY,
    isActive: true,
  })) as { id: string };
  const refresh = () => providerLimits.fetchAndPersistProviderLimits(id, "manual");
  const persisted = () => limitsDb.getProviderLimitsCache(id);

  mockMistral(proBudget(20), proSub);
  await refresh();
  assert.equal(vibeUsed(persisted()), 30);

  mockMistral(proBudget(30), proPaygSub);
  const second = await refresh();
  assert.equal(budgetCalls, 2, "manual refresh bypasses the 60s cache");
  assert.equal(vibeUsed(second.usage), 45);
  assert.equal(vibeUsed(persisted()), 45);
  assert.equal(persisted()?.plan, "Mistral Pro (PAYG)");

  mockMistral(() => json({}, 503), proPaygSub);
  const third = await refresh();
  assert.equal(budgetCalls, 3);
  assert.equal(third.usage._stale, true);
  assert.equal(third.usage._staleReason, MSG_503);
  assert.equal(vibeUsed(third.usage), 45);
  assert.equal(vibeUsed(persisted()), 45, "503 did not overwrite the persisted cache");

  mockMistral(zeroBudget, () => json(sub("FREE")));
  const fourth = await refresh();
  assert.equal(budgetCalls, 4);
  assert.equal(fourth.usage._stale, undefined);
  assert.deepEqual(persisted()?.quotas, {});
  assert.equal(persisted()?.plan, "Mistral Free");
});
