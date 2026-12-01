import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// The quota-cache regression tests are DB-backed: DATA_DIR must be set before
// any module that (transitively) loads the SQLite core is imported.
const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-kilocode-credit-"));
process.env.DATA_DIR = TEST_DATA_DIR;

const {
  KILOCODE_MISSING_TOKEN_MESSAGE,
  KILOCODE_SESSION_EXPIRED_MESSAGE,
  buildKilocodeBalanceUrl,
  buildKilocodeUsageResult,
  getKilocodeUsage,
  parseKilocodeBalance,
  resolveKilocodeToken,
} = await import("../../open-sse/services/usage/kilocode.ts");
const { getUsageForProvider } = await import("../../open-sse/services/usage.ts");
const { parseQuotaData } =
  await import("../../src/app/(dashboard)/dashboard/usage/components/ProviderLimits/quotaParsing.ts");
const { PROVIDER_LABEL, PROVIDER_ORDER } =
  await import("../../src/app/(dashboard)/dashboard/usage/components/ProviderLimits/constants.ts");
const { KILOCODE_QUOTA_SOURCE, isKilocodeCreditUsageResult, isKilocodeUsageConnection } =
  await import("../../src/shared/utils/kilocodeBalance.ts");
const core = await import("../../src/lib/db/core.ts");
const providersDb = await import("../../src/lib/db/providers.ts");
const quotaSnapshots = await import("../../src/lib/db/quotaSnapshots.ts");
const quotaCache = await import("../../src/domain/quotaCache.ts");

/**
 * Kilo Code credit monitor — the balance fetcher only talks to the fixed trusted
 * host (api.kilo.ai) with the OAuth bearer, and surfaces every failure (redirect,
 * 401/403, malformed payload, network error) as a `{ message }` instead of a zero
 * balance. The balance is informational-only: it must never gate routing because
 * Kilo also serves free/anonymous models.
 */

const BALANCE_URL = "https://api.kilo.ai/api/profile/balance";

const originalFetch = globalThis.fetch;

interface FetchCall {
  url: string;
  init: RequestInit;
}

interface QuotaRow {
  remaining: number;
  remainingPercentage?: number;
  currency?: string;
  quotaSource?: string;
  isCredits?: boolean;
  creditCount?: number;
}

interface KilocodeUsage {
  plan?: string;
  message?: string;
  quotas?: Record<string, QuotaRow>;
  remaining?: number;
  balanceUsd?: number;
  limitReached?: boolean;
}

test.afterEach(() => {
  globalThis.fetch = originalFetch;
});

test.after(() => {
  quotaCache.stopBackgroundRefresh();
  quotaCache.__clearForTests();
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function mockFetch(
  respond: (url: string, init: RequestInit) => Response | Promise<Response>
): FetchCall[] {
  const calls: FetchCall[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    calls.push({ url, init });
    return respond(url, init);
  }) as typeof fetch;
  return calls;
}

function balanceResponse(body: unknown, contentType = "application/json") {
  return new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status: 200,
    headers: { "content-type": contentType },
  });
}

function connection(accessToken?: string, provider = "kilocode") {
  return { id: `conn-${provider}`, provider, accessToken };
}

function headerValue(init: RequestInit, name: string): string | undefined {
  const headers = init.headers as Record<string, string>;
  return headers[name];
}

function firstQuota(result: KilocodeUsage): QuotaRow {
  const quotas = Object.values(result.quotas ?? {});
  assert.equal(quotas.length, 1);
  return quotas[0];
}

// ── Balance shaping ─────────────────────────────────────────────────────────

test("renders the balance as a USD credits row", async () => {
  mockFetch(() => balanceResponse({ balance: 327.46183, isDepleted: false }));

  const result = await getKilocodeUsage(connection("eyJ-token"));
  const quota = firstQuota(result);

  assert.equal(quota.remaining, 327.46);
  assert.equal(quota.currency, "USD");
  assert.equal(quota.quotaSource, "kilocodeProfileBalance");
  assert.equal(result.balanceUsd, 327.46);
  assert.equal(result.limitReached, false);
  assert.equal(result.plan, "Kilo Code");
});

test("isDepleted: true is limitReached with 0% remaining", async () => {
  mockFetch(() => balanceResponse({ balance: 0, isDepleted: true }));

  const result = await getKilocodeUsage(connection("eyJ-token"));
  const quota = firstQuota(result);

  assert.equal(quota.remaining, 0);
  assert.equal(result.limitReached, true);
  assert.equal(quota.remainingPercentage, 0);
  assert.equal(result.plan, "Kilo Code (Depleted)");
});

test("zero balance without isDepleted is still limitReached", async () => {
  mockFetch(() => balanceResponse({ balance: 0 }));

  const result = await getKilocodeUsage(connection("eyJ-token"));
  assert.equal(firstQuota(result).remaining, 0);
  assert.equal(result.limitReached, true);
});

// ── Authentication ──────────────────────────────────────────────────────────

test("sends the OAuth bearer to the fixed api.kilo.ai balance URL", async () => {
  const calls = mockFetch(() => balanceResponse({ balance: 10 }));
  await getKilocodeUsage(connection("eyJ-secret-token"));

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, BALANCE_URL);
  assert.equal(new URL(calls[0].url).hostname, "api.kilo.ai");
  assert.equal(headerValue(calls[0].init, "Authorization"), "Bearer eyJ-secret-token");
  assert.equal(calls[0].init.redirect, "manual");
  assert.equal(calls[0].init.method, "GET");
});

test("missing token returns the missing-token message without fetching", async () => {
  const calls = mockFetch(() => balanceResponse({}));
  const result: KilocodeUsage = await getKilocodeUsage(connection(undefined));
  assert.equal(result.message, KILOCODE_MISSING_TOKEN_MESSAGE);
  assert.equal(calls.length, 0);
});

test("resolveKilocodeToken prefers accessToken, then providerSpecificData.accessToken", () => {
  assert.equal(resolveKilocodeToken({ accessToken: " top " }), "top");
  assert.equal(resolveKilocodeToken({ providerSpecificData: { accessToken: "scoped" } }), "scoped");
  assert.equal(resolveKilocodeToken({}), "");
});

// ── Expired session and redirects ───────────────────────────────────────────

test("HTTP 302 redirect returns the expired-session message", async () => {
  const calls = mockFetch(
    () => new Response(null, { status: 302, headers: { location: "https://app.kilo.ai/login" } })
  );
  const result = await getKilocodeUsage(connection("eyJ-token"));
  assert.equal(result.message, KILOCODE_SESSION_EXPIRED_MESSAGE);
  assert.equal(result.quotas, undefined);
  assert.equal(calls[0].init.redirect, "manual");
});

for (const status of [401, 403]) {
  test(`HTTP ${status} returns the expired-session message`, async () => {
    mockFetch(() => new Response("unauthorized", { status }));
    const result = await getKilocodeUsage(connection("eyJ-token"));
    assert.equal(result.message, KILOCODE_SESSION_EXPIRED_MESSAGE);
    assert.equal(result.quotas, undefined);
  });
}

// ── Discarded error bodies are released (AGENTS.md: cancel discarded bodies) ─

for (const [label, status, message] of [
  ["HTTP 302 redirect", 302, KILOCODE_SESSION_EXPIRED_MESSAGE],
  ["HTTP 401", 401, KILOCODE_SESSION_EXPIRED_MESSAGE],
  ["HTTP 403", 403, KILOCODE_SESSION_EXPIRED_MESSAGE],
  ["HTTP 500 non-ok", 500, "Kilo Code balance returned HTTP 500."],
] as const) {
  test(`${label} cancels the discarded response body`, async () => {
    let cancelCalls = 0;
    const body = {
      cancel: async () => {
        cancelCalls += 1;
      },
    };
    mockFetch(
      () =>
        ({
          status,
          ok: status >= 200 && status < 300,
          type: "basic",
          redirected: false,
          headers: new Headers(),
          body,
          text: async () => "discarded",
        }) as unknown as Response
    );
    const result = await getKilocodeUsage(connection("eyJ-token"));
    assert.equal(cancelCalls, 1);
    assert.deepEqual(result, { message });
  });
}

// ── Malformed payloads ──────────────────────────────────────────────────────

for (const [label, body] of [
  ["plain text", "Internal error"],
  ["HTML", "<!doctype html><html><body>Login</body></html>"],
] as const) {
  test(`non-JSON ${label} body returns an error, never a zero balance`, async () => {
    mockFetch(() => balanceResponse(body, "text/html"));
    const result = await getKilocodeUsage(connection("eyJ-token"));
    assert.equal(typeof result.message, "string");
    assert.match(result.message, /non-JSON/);
    assert.equal(result.quotas, undefined);
  });
}

for (const [label, payload] of [
  ["missing balance", { isDepleted: false }],
  ["string balance", { balance: "100" }],
  ["null balance", { balance: null }],
  ["array payload", []],
] as const) {
  test(`${label} returns an error, never a zero balance`, async () => {
    mockFetch(() => balanceResponse(payload));
    const result = await getKilocodeUsage(connection("eyJ-token"));
    assert.equal(typeof result.message, "string");
    assert.equal(result.quotas, undefined);
  });
}

test("invalid isDepleted flag is rejected", () => {
  const parsed = parseKilocodeBalance({ balance: 5, isDepleted: "yes" });
  assert.ok("error" in parsed);
});

// ── Network failure and timeout ─────────────────────────────────────────────

test("network failure returns a descriptive error, never a zero balance", async () => {
  mockFetch(() => {
    throw new TypeError("fetch failed: ECONNREFUSED");
  });
  const result = await getKilocodeUsage(connection("eyJ-token"));
  assert.match(result.message, /request failed/);
  assert.equal(result.quotas, undefined);
});

for (const name of ["AbortError", "TimeoutError"]) {
  test(`${name} returns a timeout error, never a zero balance`, async () => {
    mockFetch(() => {
      throw new DOMException("The operation was aborted.", name);
    });
    const result = await getKilocodeUsage(connection("eyJ-token"));
    assert.equal(result.message, "Kilo Code balance request timed out.");
    assert.equal(result.quotas, undefined);
  });
}

// ── Credential non-leakage ──────────────────────────────────────────────────

test("error messages never contain the token value", async () => {
  const secret = "eyJ-super-secret-token-value-42";
  const scenarios: Array<() => Response> = [
    () => {
      throw new TypeError(`fetch failed`);
    },
    () => new Response(null, { status: 302, headers: { location: "/login" } }),
    () => new Response("denied", { status: 401 }),
    () => new Response("oops", { status: 500 }),
    () => balanceResponse("not json", "text/plain"),
    () => balanceResponse({ balance: "x" }),
  ];

  for (const scenario of scenarios) {
    mockFetch(scenario);
    const result: KilocodeUsage = await getKilocodeUsage(connection(secret));
    assert.equal(typeof result.message, "string");
    assert.ok(!result.message.includes(secret), `message leaked token: ${result.message}`);
  }
});

// ── Provider selection & dispatch ───────────────────────────────────────────

test("getUsageForProvider dispatches kilocode to the Kilo balance fetcher", async () => {
  const calls = mockFetch(() => balanceResponse({ balance: 55.5 }));
  const result: KilocodeUsage = await getUsageForProvider({
    id: "kilo-1",
    provider: "kilocode",
    accessToken: "eyJ-token",
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, BALANCE_URL);
  assert.equal(firstQuota(result).remaining, 55.5);
});

test("unrelated providers are not routed to the Kilo fetcher", async () => {
  const calls = mockFetch(() => balanceResponse({ balance: 10 }));
  const openai: KilocodeUsage = await getUsageForProvider({
    id: "openai-1",
    provider: "openai",
    apiKey: "sk-test",
    accessToken: "eyJ-token",
  });
  assert.equal(openai.message, "Usage API not implemented for openai");
  for (const call of calls) {
    assert.ok(!call.url.includes("kilo.ai"), `unexpected Kilo fetch: ${call.url}`);
  }
});

// ── Dashboard quota parser ─────────────────────────────────────────────────

test("parseQuotaData renders the Kilo balance as a USD credits row", async () => {
  mockFetch(() => balanceResponse({ balance: 327.46183 }));
  const usage = await getKilocodeUsage(connection("eyJ-token"));
  const rows: QuotaRow[] = parseQuotaData("kilocode", usage);

  assert.equal(rows.length, 1);
  const [row] = rows;
  assert.equal(row.isCredits, true);
  assert.equal(row.currency, "USD");
  assert.equal(row.creditCount, 327.46);
  assert.equal(row.remaining, 327.46);
});

test("parseQuotaData returns no rows for a Kilo error so the top-level message renders", () => {
  for (const message of [KILOCODE_SESSION_EXPIRED_MESSAGE, KILOCODE_MISSING_TOKEN_MESSAGE]) {
    assert.deepEqual(parseQuotaData("kilocode", { message }), []);
  }
});

// ── Provider Limits label / order ──────────────────────────────────────────

test("Kilo Code has a Provider Limits label and order slot", () => {
  assert.equal(PROVIDER_LABEL.kilocode, "Kilo Code");
  assert.equal(PROVIDER_ORDER.kilocode, 19);
});

// ── Informational-only markers ─────────────────────────────────────────────

test("isKilocodeUsageConnection only matches the first-class kilocode provider", () => {
  assert.equal(isKilocodeUsageConnection({ provider: "kilocode" }), true);
  assert.equal(isKilocodeUsageConnection({ provider: "kilo-gateway" }), false);
  assert.equal(isKilocodeUsageConnection({ provider: "openai-compatible-chat-x" }), false);
  assert.equal(isKilocodeUsageConnection(null), false);
});

test("isKilocodeCreditUsageResult recognizes plan and quotaSource markers", () => {
  const full = buildKilocodeUsageResult({ balance: 12.5, isDepleted: false });
  assert.equal(isKilocodeCreditUsageResult(full), true);
  assert.equal(isKilocodeCreditUsageResult({ quotas: full.quotas }), true);
  assert.equal(isKilocodeCreditUsageResult({ plan: "Kilo Code (Depleted)", quotas: {} }), true);
  assert.equal(isKilocodeCreditUsageResult({ plan: "Credits", quotas: {} }), false);
  assert.equal(isKilocodeCreditUsageResult(null), false);
});

// ── Routing isolation: the balance is informational-only ────────────────────

async function loadSaturationModules() {
  const sat = await import("../../src/lib/quota/saturationSignals.ts");
  const combo = await import("../../open-sse/services/combo/quotaStrategies.ts");
  return { sat, combo };
}

const SATURATION_DIMS = [
  { unit: "percent", window: "5h" },
  { unit: "percent", window: "weekly" },
] as const;

function comboTarget(provider: string, connectionId: string) {
  return {
    kind: "model" as const,
    stepId: connectionId,
    executionKey: `key-${connectionId}`,
    modelStr: `${provider}/model-a`,
    provider,
    providerId: provider,
    connectionId,
    weight: 1,
    label: null,
  };
}

test("getSaturation returns 0 for kilocode and never fetches the balance", async () => {
  const { sat } = await loadSaturationModules();
  sat._clearSaturationCache();
  const calls = mockFetch(() => balanceResponse({ balance: 0, isDepleted: true }));
  try {
    const before = calls.length;
    for (const dim of SATURATION_DIMS) {
      assert.equal(await sat.getSaturation("conn-kilo", "kilocode", dim), 0);
      assert.equal(
        await sat.getSaturation("conn-kilo", "kilocode", dim, { provider: "kilocode" }),
        0
      );
    }
    assert.equal(calls.length, before, "no Kilo balance fetch on the routing path");
  } finally {
    sat._clearSaturationCache();
  }
});

test("getSaturation ignores a Kilo credit result surfaced without a connection snapshot", async () => {
  const { sat } = await loadSaturationModules();
  sat._clearSaturationCache();
  sat._clearRateLimitHeaders();
  const exhausted = buildKilocodeUsageResult({ balance: 0, isDepleted: true });
  try {
    sat.__setGenericUsageFetcherForTests(async () => exhausted);
    const value = await sat.getSaturation("conn-kilo-nosnap", "some-compat", {
      unit: "percent",
      window: "5h",
    });
    assert.equal(value, 0);
  } finally {
    sat.__setGenericUsageFetcherForTests(null);
    sat._clearSaturationCache();
  }
});

test("orderTargetsByHeadroom treats an exhausted Kilo target as full headroom", async () => {
  const { sat, combo } = await loadSaturationModules();
  sat._clearSaturationCache();
  sat._clearRateLimitHeaders();
  sat.__setGenericUsageFetcherForTests(async (_connectionId, provider) =>
    provider === "testprov-busy"
      ? { percentUsed: 0.5 }
      : buildKilocodeUsageResult({ balance: 0, isDepleted: true })
  );
  try {
    const busy = comboTarget("testprov-busy", "conn-busy");
    const kilo = comboTarget("kilocode", "conn-kilo-headroom");
    const ordered = await combo.orderTargetsByHeadroom([busy, kilo], "combo-kilo", {
      warn: () => {},
    });
    assert.deepEqual(
      ordered.map((t) => t.connectionId),
      ["conn-kilo-headroom", "conn-busy"]
    );
  } finally {
    sat.__setGenericUsageFetcherForTests(null);
    sat._clearSaturationCache();
  }
});

// ── Routing isolation: the background quota-cache refresh ───────────────────

const STALE_429_AGE_MS = 6 * 60 * 1000; // past the 5-minute 429 TTL

async function seedKilocodeOAuthConnection(name: string): Promise<string> {
  const created = (await providersDb.createProviderConnection({
    provider: "kilocode",
    authType: "oauth",
    name,
    accessToken: `eyJ-${name}`,
    isActive: true,
    providerSpecificData: { passthroughModels: false },
  })) as { id: string };
  return created.id;
}

test("background refresh with a $0 Kilo balance never renews a stale 429 park", async () => {
  quotaCache.__clearForTests();
  const connId = await seedKilocodeOAuthConnection("kilo-refresh-stale-429");
  const calls = mockFetch((url) =>
    url === BALANCE_URL ? balanceResponse({ balance: 0 }) : new Response(null, { status: 404 })
  );
  try {
    quotaCache.markAccountExhaustedFrom429(connId, "kilocode");
    const seeded = quotaCache.getQuotaCache(connId);
    assert.ok(seeded);
    const staleFetchedAt = Date.now() - STALE_429_AGE_MS;
    seeded.fetchedAt = staleFetchedAt;
    assert.equal(quotaCache.isAccountQuotaExhausted(connId), false, "429 park already expired");

    await quotaCache.__refreshEntryForTests(seeded);

    assert.equal(
      calls.filter((call) => call.url === BALANCE_URL).length,
      1,
      "the balance was read on the refresh path"
    );
    const after = quotaCache.getQuotaCache(connId);
    assert.ok(after);
    assert.equal(after.fetchedAt, staleFetchedAt, "balance read must not renew the 429 park");
    // The prior entry is left untouched: `exhausted` is still the ORIGINAL stale
    // 429 mark (neither renewed nor cleared by the balance read), and its park
    // deadline is unchanged — so isAccountQuotaExhausted() sees it expired.
    assert.equal(after.exhausted, true, "the prior stale 429 mark is left as-is");
    assert.equal(after.nextResetAt, null, "no park deadline is retained from the balance read");
    assert.equal(after.quotas.credits_usd, undefined, "no credits_usd routing window cached");
    assert.equal(quotaCache.isAccountQuotaExhausted(connId), false);
  } finally {
    quotaCache.__clearForTests();
  }
});

test("background refresh with a $0 Kilo balance creates no routing cache entry or snapshot", async () => {
  quotaCache.__clearForTests();
  const connId = await seedKilocodeOAuthConnection("kilo-refresh-fresh");
  const calls = mockFetch((url) =>
    url === BALANCE_URL ? balanceResponse({ balance: 0 }) : new Response(null, { status: 404 })
  );
  try {
    await quotaCache.__refreshEntryForTests({
      connectionId: connId,
      provider: "kilocode",
      quotas: {},
      fetchedAt: Date.now(),
      exhausted: false,
      nextResetAt: null,
    });

    assert.equal(
      calls.filter((call) => call.url === BALANCE_URL).length,
      1,
      "the balance was read on the refresh path"
    );
    assert.equal(quotaCache.getQuotaCache(connId), null, "no routing cache entry created");

    // Persistence: no snapshot row may re-hydrate the balance as exhaustion.
    assert.deepEqual(quotaSnapshots.getLatestQuotaSnapshotsForConnection(connId), []);
    quotaCache.__clearForTests();
    assert.equal(quotaCache.getQuotaWindowStatus(connId, "credits_usd"), null);
    assert.equal(quotaCache.isAccountQuotaExhausted(connId), false);

    // Display: the plain dashboard usage path still reports the real balance.
    const stored = await providersDb.getProviderConnectionById(connId);
    assert.ok(stored);
    const usage: KilocodeUsage = await getUsageForProvider(stored);
    assert.equal(usage.message, undefined);
    assert.equal(usage.balanceUsd, 0);
    assert.equal(usage.quotas?.credits_usd?.quotaSource, KILOCODE_QUOTA_SOURCE);
  } finally {
    quotaCache.__clearForTests();
  }
});

test("buildKilocodeBalanceUrl pins the trusted host", () => {
  assert.equal(buildKilocodeBalanceUrl(), BALANCE_URL);
  assert.equal(new URL(buildKilocodeBalanceUrl()).hostname, "api.kilo.ai");
});

// ── Control: the shared predicate did not neuter real providers ─────────────
//
// Both assertions run through the SAME setQuotaCache boundary that now drops
// informational credit windows. If the informational check were written as a
// provider-wide / connection-wide exemption instead of a payload-marker match,
// a real 0% quota window would stop reaching `exhausted` and these fail.

test("a real quota-exhausted provider still reaches exhausted through setQuotaCache", () => {
  quotaCache.__clearForTests();
  try {
    // gemini/claude-style shape: a genuine plan window reported at 0% remaining.
    for (const provider of ["gemini", "claude"]) {
      const connectionId = `control-exhausted-${provider}`;
      quotaCache.setQuotaCache(connectionId, provider, {
        daily: { remainingPercentage: 0, resetAt: null },
      });
      const entry = quotaCache.getQuotaCache(connectionId);
      assert.ok(entry, `${provider}: routing cache entry written`);
      assert.equal(entry.exhausted, true, `${provider}: 0% window still exhausts the connection`);
      assert.equal(quotaCache.isAccountQuotaExhausted(connectionId), true);
    }
  } finally {
    quotaCache.__clearForTests();
  }
});

test("a mixed payload keeps its real windows and drops only the credit row", () => {
  quotaCache.__clearForTests();
  try {
    const connectionId = "control-mixed-payload";
    quotaCache.setQuotaCache(connectionId, "antigravity", {
      credits_usd: { remainingPercentage: 0, quotaSource: KILOCODE_QUOTA_SOURCE },
      daily: { remainingPercentage: 100, resetAt: null },
    });
    const entry = quotaCache.getQuotaCache(connectionId);
    assert.ok(entry);
    assert.equal(entry.quotas.credits_usd, undefined, "credit row never enters the cache");
    assert.ok(entry.quotas.daily, "the real window is still cached");
    assert.equal(entry.exhausted, false, "the dropped credit row cannot exhaust the connection");
  } finally {
    quotaCache.__clearForTests();
  }
});
