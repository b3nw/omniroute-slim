import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// providerLimits / quotaCache are DB-backed: DATA_DIR must be set before the modules
// that (transitively) load the SQLite core are imported.
const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-mistral-quota-"));
process.env.DATA_DIR = TEST_DATA_DIR;

const mistral = await import("../../open-sse/services/usage/mistral.ts");
const usage = await import("../../open-sse/services/usage.ts");
const { USAGE_FETCHER_PROVIDERS: FETCHER_LIST } =
  await import("../../open-sse/services/usage/fetcherProviders.ts");
const { USAGE_SUPPORTED_PROVIDERS } = await import("../../src/shared/constants/providers.ts");
const informational = await import("../../src/shared/utils/informationalQuotaSources.ts");
const headers = await import("../../open-sse/services/rateLimitManager/headers.ts");
const rlm = await import("../../open-sse/services/rateLimitManager.ts");
const preflight = await import("../../open-sse/services/quotaPreflight.ts");
const generic = await import("../../open-sse/services/genericQuotaFetcher.ts");
const sat = await import("../../src/lib/quota/saturationSignals.ts");
const providerLimits = await import("../../src/lib/usage/providerLimits.ts");
const core = await import("../../src/lib/db/core.ts");
const providersDb = await import("../../src/lib/db/providers.ts");
const quotaCache = await import("../../src/domain/quotaCache.ts");

const {
  MISTRAL_BUDGET_URL,
  MISTRAL_SUBSCRIPTION_URL,
  MISTRAL_NON_CANONICAL_MESSAGE,
  MISTRAL_MISSING_KEY_MESSAGE,
  MISTRAL_INVALID_KEY_MESSAGE,
  formatMistralPlanLabel,
  getMistralUsage,
  isCanonicalMistralConnection,
  resetMistralUsageCacheForTests,
} = mistral;

type MistralUsageResult = Awaited<ReturnType<typeof getMistralUsage>>;
type Responder = () => Response | Promise<Response>;
type JsonValue = Record<string, unknown> | unknown[] | string | number | null;

const KEY = "sk-mistral-test-key-0001";
const RESET = "2026-12-01T00:00:00Z";
const originalFetch = globalThis.fetch;

interface FetchCall {
  url: string;
  init: RequestInit;
}

test.beforeEach(() => {
  resetMistralUsageCacheForTests();
});

test.afterEach(() => {
  globalThis.fetch = originalFetch;
});

test.after(async () => {
  await rlm.__resetRateLimitManagerForTests();
  quotaCache.stopBackgroundRefresh();
  quotaCache.__clearForTests();
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function json(body: JsonValue, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function mockMistral(budget: Responder, subscription: Responder = () => json(sub("EDU"))) {
  const calls: FetchCall[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    calls.push({ url, init });
    if (url === MISTRAL_BUDGET_URL) return budget();
    if (url === MISTRAL_SUBSCRIPTION_URL) return subscription();
    return new Response(null, { status: 404 });
  }) as typeof fetch;
  return calls;
}

/** A response object whose body records cancel() calls (no readable stream). */
function trackedResponse(status: number, onCancel: () => void, type: ResponseType = "basic") {
  return {
    status,
    ok: status >= 200 && status < 300,
    type,
    redirected: false,
    headers: new Headers(),
    body: {
      cancel: async () => {
        onCancel();
      },
    },
    text: async () => "discarded",
  } as unknown as Response;
}

function pool(usagePct: number, initial: number, currency: string | null = "USD", payg = false) {
  return {
    usage_percentage: usagePct,
    initial_budget: initial,
    currency,
    reset_at: RESET,
    payg_enabled: payg,
  };
}

function sub(planName: string | null, extra: Record<string, unknown> = {}) {
  return {
    plan_name: planName,
    payg_enabled: false,
    vibe_payg_enabled: false,
    enterprise: false,
    ...extra,
  };
}

// Live EDU shape, with the undocumented top-level mirrors deliberately set to values
// that differ from both pools so a regression that read them would be visible.
const EDU_BUDGET = {
  vibe_budget: pool(2.4615698, 150.0),
  api_budget: pool(0.00002, 15.0),
  usage_percentage: 77,
  initial_budget: 999,
  currency: "JPY",
  reset_at: "2030-01-01T00:00:00Z",
};

function conn(extra: Record<string, unknown> = {}) {
  return { id: "conn-mistral", provider: "mistral", apiKey: KEY, ...extra };
}

// ── Plan matrix & window shaping ────────────────────────────────────────────

test("EDU (USD): Vibe + API windows from nested pools, top-level mirrors ignored", async () => {
  mockMistral(() => json(EDU_BUDGET));
  const result = await getMistralUsage(conn());

  assert.equal(result.plan, "Mistral Student (EDU)");
  assert.equal(result.message, undefined);
  assert.deepEqual(Object.keys(result.quotas ?? {}), ["vibe_monthly", "api_monthly"]);
  assert.deepEqual(result.quotas?.vibe_monthly, {
    used: 3.69,
    total: 150,
    remaining: 146.31,
    remainingPercentage: 100 - 2.4615698,
    resetAt: "2026-12-01T00:00:00.000Z",
    unlimited: false,
    overPlan: false,
    displayName: "Vibe Code (Monthly)",
    quotaSource: "mistralBillingBudget",
    fractionReported: false,
    currency: "USD",
  });
  const api = result.quotas?.api_monthly;
  assert.equal(api?.used, 0);
  assert.equal(api?.total, 15);
  assert.equal(api?.remaining, 15);
  assert.equal(api?.currency, "USD");
  assert.equal(api?.displayName, "API Studio (Monthly)");
  for (const quota of Object.values(result.quotas ?? {})) {
    assert.notEqual(quota.total, 999, "top-level initial_budget mirror must be ignored");
    assert.notEqual(quota.currency, "JPY", "top-level currency mirror must be ignored");
  }
});

test("Pro / Individual (EUR) maps to Mistral Pro with EUR windows", async () => {
  mockMistral(
    () => json({ vibe_budget: pool(5, 255.0, "eur"), api_budget: pool(10, 25.5, " EUR ") }),
    () => json(sub("INDIVIDUAL"))
  );
  const result = await getMistralUsage(conn());
  assert.equal(result.plan, "Mistral Pro");
  assert.equal(result.quotas?.vibe_monthly?.currency, "EUR");
  assert.equal(result.quotas?.vibe_monthly?.used, 12.75);
  assert.equal(result.quotas?.vibe_monthly?.total, 255);
  assert.equal(result.quotas?.api_monthly?.currency, "EUR");
  assert.equal(result.quotas?.api_monthly?.used, 2.55);
});

test("Team: 200 budget renders windows; member 403 keeps the plan with an RBAC message", async () => {
  mockMistral(
    () => json({ vibe_budget: pool(20, 300), api_budget: pool(1, 50) }),
    () => json(sub("TEAM"))
  );
  const ok = await getMistralUsage(conn());
  assert.equal(ok.plan, "Mistral Team");
  assert.equal(ok.quotas?.vibe_monthly?.used, 60);

  resetMistralUsageCacheForTests();
  mockMistral(
    () => json({ detail: "forbidden" }, 403),
    () => json(sub("TEAM"))
  );
  const denied = await getMistralUsage(conn());
  assert.deepEqual(denied, {
    plan: "Mistral Team",
    message:
      "Mistral API key lacks the see_org_inference_usage permission to view organization budgets.",
  });
  assert.doesNotMatch(denied.message ?? "", /rejected|401/);
});

test("Free plan with a zero allowance reports the free-tier message", async () => {
  mockMistral(
    () => json({ vibe_budget: pool(0, 0, null), api_budget: pool(0, 0, null) }),
    () => json(sub("FREE"))
  );
  assert.deepEqual(await getMistralUsage(conn()), {
    plan: "Mistral Free",
    quotas: {},
    message:
      "Mistral Free plan has no included monthly budget; API access is governed by free-tier rate limits.",
  });
});

test("Studio PAYG-only (FREE + payg_enabled) is Mistral PAYG, never Mistral Free (PAYG)", async () => {
  mockMistral(
    () => json({ vibe_budget: pool(0, 0, null), api_budget: pool(0, 0, null) }),
    () => json(sub("FREE", { payg_enabled: true }))
  );
  const result = await getMistralUsage(conn());
  assert.equal(result.plan, "Mistral PAYG");
  assert.deepEqual(result.quotas, {});
  assert.equal(
    result.message,
    "Mistral Pay-As-You-Go active. Prepaid credit balance is not exposed by standard API key endpoints."
  );
});

test("Enterprise (enterprise: true, plan TEAM) with and without a custom allowance", async () => {
  mockMistral(
    () => json({ vibe_budget: pool(10, 500, "EUR"), api_budget: null }),
    () => json(sub("TEAM", { enterprise: true }))
  );
  const custom = await getMistralUsage(conn());
  assert.equal(custom.plan, "Mistral Enterprise");
  assert.deepEqual(Object.keys(custom.quotas ?? {}), ["vibe_monthly"]);
  assert.equal(custom.quotas?.vibe_monthly?.used, 50);

  resetMistralUsageCacheForTests();
  mockMistral(
    () => json({ vibe_budget: pool(0, 0), api_budget: pool(0, 0) }),
    () => json(sub("TEAM", { enterprise: true }))
  );
  const none = await getMistralUsage(conn());
  assert.equal(none.plan, "Mistral Enterprise");
  assert.deepEqual(none.quotas, {});
  assert.equal(
    none.message,
    "Mistral Enterprise plan has no monthly allowance reported on /v1/billing/budget."
  );
});

test("PAYG overage keeps the real spend; negative drift clamps to zero", async () => {
  mockMistral(() => json({ vibe_budget: pool(130, 150, "USD", true), api_budget: pool(-3, 15) }));
  const result = await getMistralUsage(conn());
  const vibe = result.quotas?.vibe_monthly;
  assert.equal(vibe?.used, 195);
  assert.equal(vibe?.total, 150);
  assert.equal(vibe?.remaining, 0);
  assert.equal(vibe?.remainingPercentage, 0);
  assert.equal(vibe?.overPlan, true);
  assert.equal(vibe?.displayName, "Vibe Code (Monthly) · PAYG");
  assert.equal(result.plan, "Mistral Student (EDU · PAYG)");

  const api = result.quotas?.api_monthly;
  assert.equal(api?.used, 0);
  assert.equal(api?.remaining, 15);
  assert.equal(api?.remainingPercentage, 100);
  assert.equal(api?.overPlan, false);
  assert.equal(api?.displayName, "API Studio (Monthly)");
});

test("missing/null currency falls back to a percentage-only window (no invented USD)", async () => {
  mockMistral(() => json({ vibe_budget: pool(40, 150, null), api_budget: pool(10, 15, "") }));
  const result = await getMistralUsage(conn());
  const vibe = result.quotas?.vibe_monthly;
  assert.equal(vibe?.fractionReported, true);
  assert.equal(vibe?.currency, undefined);
  assert.equal(vibe?.used, 40);
  assert.equal(vibe?.total, 100);
  assert.equal(vibe?.remaining, 60);
  assert.equal(vibe?.remainingPercentage, 60);
  assert.equal(result.quotas?.api_monthly?.currency, undefined);
  assert.equal(result.quotas?.api_monthly?.fractionReported, true);
});

for (const [label, responder] of [
  ["HTTP 500", () => json({ error: "boom" }, 500)],
  [
    "network reject",
    () => {
      throw new TypeError("fetch failed");
    },
  ],
] as const) {
  test(`/subscription ${label} still returns budget windows with a fallback plan`, async () => {
    mockMistral(() => json(EDU_BUDGET), responder);
    const plain = await getMistralUsage(conn());
    assert.equal(plain.plan, "Mistral");
    assert.deepEqual(Object.keys(plain.quotas ?? {}), ["vibe_monthly", "api_monthly"]);

    resetMistralUsageCacheForTests();
    mockMistral(() => json({ vibe_budget: pool(1, 150, "USD", true) }), responder);
    const payg = await getMistralUsage(conn());
    assert.equal(payg.plan, "Mistral (PAYG)");
    assert.equal(payg.quotas?.vibe_monthly?.displayName, "Vibe Code (Monthly) · PAYG");
  });
}

test("formatMistralPlanLabel covers every plan branch", () => {
  const cases: Array<[Record<string, unknown> | null, boolean, string]> = [
    [sub("TEAM", { enterprise: true }), false, "Mistral Enterprise"],
    [sub("ENTERPRISE"), true, "Mistral Enterprise (PAYG)"],
    [sub("INDIVIDUAL"), false, "Mistral Pro"],
    [sub("INDIVIDUAL"), true, "Mistral Pro (PAYG)"],
    [sub("EDU"), false, "Mistral Student (EDU)"],
    [sub("EDU"), true, "Mistral Student (EDU · PAYG)"],
    [sub("TEAM"), false, "Mistral Team"],
    [sub("TEAM"), true, "Mistral Team (PAYG)"],
    [sub("PAY_AS_YOU_GO"), false, "Mistral PAYG"],
    [sub("FREE"), true, "Mistral PAYG"],
    [sub("FREE"), false, "Mistral Free"],
    [sub("BUSINESS_PLUS"), false, "Mistral Business Plus"],
    [sub("BUSINESS_PLUS"), true, "Mistral Business Plus (PAYG)"],
    [null, false, "Mistral"],
    [null, true, "Mistral (PAYG)"],
  ];
  for (const [subscription, anyPayg, expected] of cases) {
    assert.equal(formatMistralPlanLabel(subscription, anyPayg), expected);
  }
});

// ── HTTP error matrix ──────────────────────────────────────────────────────

test("401 on /budget reports a rejected key and omits the plan", async () => {
  mockMistral(() => json({ message: "Unauthorized" }, 401));
  assert.deepEqual(await getMistralUsage(conn()), {
    message: "Mistral API key was rejected (HTTP 401). Check or rotate the key.",
  });
});

for (const [status, message] of [
  [402, "Mistral billing budget unavailable (HTTP 402 — payment required or budget exhausted)."],
  [404, "Mistral billing budget endpoint not available (HTTP 404)."],
  [503, "Mistral billing API unavailable (HTTP 503)."],
] as const) {
  test(`HTTP ${status} on /budget keeps the subscription plan`, async () => {
    mockMistral(() => json({}, status));
    assert.deepEqual(await getMistralUsage(conn()), {
      plan: "Mistral Student (EDU)",
      message,
    });
  });
}

for (const [label, budget, detail] of [
  ["invalid JSON", () => new Response("<html>oops</html>"), "invalid JSON response"],
  ["array JSON", () => json([1, 2, 3]), "budget payload was not a JSON object"],
  ["null JSON", () => json(null), "budget payload was not a JSON object"],
] as const) {
  test(`${label} budget is reported as unavailable, never as zero quotas`, async () => {
    mockMistral(budget);
    const result = await getMistralUsage(conn());
    assert.equal(result.message, `Mistral billing API unavailable (${detail}).`);
    assert.equal(result.quotas, undefined);
    assert.equal(result.plan, "Mistral Student (EDU)");
  });
}

test("timeout on /budget is reported as unavailable", async () => {
  mockMistral(() => {
    throw new DOMException("The operation was aborted.", "TimeoutError");
  });
  const result = await getMistralUsage(conn());
  assert.equal(result.message, "Mistral billing API unavailable (request timed out).");
});

for (const [label, response] of [
  ["302 redirect", (cancel: () => void) => trackedResponse(302, cancel)],
  ["opaqueredirect", (cancel: () => void) => trackedResponse(0, cancel, "opaqueredirect")],
] as const) {
  test(`${label} on /budget is rejected and its body cancelled`, async () => {
    let cancelled = 0;
    const calls = mockMistral(() => response(() => (cancelled += 1)));
    const result = await getMistralUsage(conn());
    assert.equal(result.message, "Mistral billing endpoint returned an unexpected redirect.");
    assert.equal(result.plan, "Mistral Student (EDU)");
    assert.equal(cancelled, 1);
    assert.ok(calls.every((call) => call.init.redirect === "manual"));
  });
}

test("non-200 /budget and /subscription bodies are cancelled", async () => {
  let cancelled = 0;
  mockMistral(
    () => trackedResponse(500, () => (cancelled += 1)),
    () => trackedResponse(403, () => (cancelled += 1))
  );
  const result = await getMistralUsage(conn());
  assert.equal(cancelled, 2);
  assert.equal(result.plan, undefined);
  assert.equal(result.message, "Mistral billing API unavailable (HTTP 500).");
});

test("bodies over 64 KiB are rejected (stream and text fallback) and never cached", async () => {
  const oversized = JSON.stringify({ vibe_budget: pool(1, 150), pad: "x".repeat(70 * 1024) });
  const calls = mockMistral(() => new Response(oversized));
  const streamed = await getMistralUsage(conn());
  assert.equal(streamed.message, "Mistral billing API unavailable (response exceeded 64 KiB).");

  mockMistral(
    () =>
      ({
        status: 200,
        ok: true,
        type: "basic",
        redirected: false,
        headers: new Headers(),
        body: null,
        text: async () => oversized,
      }) as unknown as Response
  );
  const fallback = await getMistralUsage(conn());
  assert.equal(fallback.message, "Mistral billing API unavailable (response exceeded 64 KiB).");
  assert.equal(calls.length, 2, "first mock saw budget + subscription only");
});

// ── Transport, cache and secret hygiene ────────────────────────────────────

test("fetches both fixed endpoints concurrently with a trimmed bearer and manual redirects", async () => {
  const calls = mockMistral(() => json(EDU_BUDGET));
  await getMistralUsage(conn({ apiKey: `  ${KEY}\n` }));
  assert.deepEqual(calls.map((call) => call.url).sort(), [
    MISTRAL_BUDGET_URL,
    MISTRAL_SUBSCRIPTION_URL,
  ]);
  for (const call of calls) {
    assert.equal(call.init.method, "GET");
    assert.equal(call.init.redirect, "manual");
    assert.ok(call.init.signal instanceof AbortSignal);
    assert.deepEqual(call.init.headers, {
      Authorization: `Bearer ${KEY}`,
      Accept: "application/json",
    });
  }
});

test("missing and control-character keys never reach fetch", async () => {
  const calls = mockMistral(() => json(EDU_BUDGET));
  assert.deepEqual(await getMistralUsage(conn({ apiKey: "   " })), {
    message: MISTRAL_MISSING_KEY_MESSAGE,
  });
  assert.deepEqual(await getMistralUsage(conn({ apiKey: undefined })), {
    message: MISTRAL_MISSING_KEY_MESSAGE,
  });
  assert.deepEqual(await getMistralUsage(conn({ apiKey: `${KEY}\r\nX-Injected: 1` })), {
    message: MISTRAL_INVALID_KEY_MESSAGE,
  });
  assert.equal(calls.length, 0);
});

test("a 200 budget is cached for 60s and returned as a defensive copy", async (t) => {
  const calls = mockMistral(() => json(EDU_BUDGET));
  const first = await getMistralUsage(conn());
  assert.equal(calls.length, 2);
  if (first.quotas?.vibe_monthly) first.quotas.vibe_monthly.used = -1;

  const second = await getMistralUsage(conn());
  assert.equal(calls.length, 2, "cache hit makes no new requests");
  assert.equal(second.quotas?.vibe_monthly?.used, 3.69, "cached object was not mutated");

  const now = Date.now();
  t.mock.method(Date, "now", () => now + 61_000);
  await getMistralUsage(conn());
  assert.equal(calls.length, 4, "expired entry refetches");
});

test("401 is never cached, so a fixed key succeeds on the next refresh", async () => {
  let status = 401;
  const calls = mockMistral(() => (status === 401 ? json({}, 401) : json(EDU_BUDGET)));
  const rejected = await getMistralUsage(conn());
  assert.match(rejected.message ?? "", /HTTP 401/);
  status = 200;
  const recovered = await getMistralUsage(conn());
  assert.equal(recovered.plan, "Mistral Student (EDU)");
  assert.equal(calls.length, 4);

  // A rotated key is a different cache entry and fetches immediately.
  await getMistralUsage(conn({ apiKey: "sk-mistral-test-key-0002" }));
  assert.equal(calls.length, 6);
});

test("errors never echo the API key", async () => {
  const scenarios: Responder[] = [
    () => {
      throw new TypeError(`connect ECONNREFUSED while sending Bearer ${KEY}`);
    },
    () => json({ detail: `bad key ${KEY}` }, 500),
    () => new Response(`not json ${KEY}`),
    () => trackedResponse(302, () => {}),
  ];
  for (const scenario of scenarios) {
    resetMistralUsageCacheForTests();
    mockMistral(scenario, scenario);
    const result: MistralUsageResult = await getMistralUsage(conn());
    assert.equal(typeof result.message, "string");
    assert.ok(!JSON.stringify(result).includes(KEY), `leaked key: ${result.message}`);
  }
});

const NON_CANONICAL = [
  "https://codestral.mistral.ai/v1",
  "https://evil.example/v1",
  "http://api.mistral.ai/v1",
  "http://169.254.169.254/v1",
  "https://10.0.0.5/v1",
  "https://api.mistral.ai:8443/v1",
  "https://user:pass@api.mistral.ai/v1",
  "https://api.mistral.ai/v1?redirect=1",
  "https://api.mistral.ai/v1#frag",
  "https://api.mistral.ai/proxy/v1",
  "not a url",
];

test("non-canonical base URLs make zero billing calls", async () => {
  const calls = mockMistral(() => json(EDU_BUDGET));
  for (const baseUrl of NON_CANONICAL) {
    for (const shape of [{ providerSpecificData: { baseUrl } }, { baseUrl }]) {
      assert.deepEqual(await getMistralUsage(conn(shape)), {
        message: MISTRAL_NON_CANONICAL_MESSAGE,
      });
    }
  }
  // A canonical top-level URL does not launder a non-canonical providerSpecificData URL.
  assert.equal(
    isCanonicalMistralConnection(
      conn({
        baseUrl: "https://api.mistral.ai",
        providerSpecificData: { baseUrl: NON_CANONICAL[0] },
      })
    ),
    false
  );
  assert.equal(calls.length, 0);
});

test("canonical api.mistral.ai base URLs are accepted", () => {
  for (const baseUrl of [
    "",
    "   ",
    "https://api.mistral.ai",
    "https://API.MISTRAL.AI/v1/",
    "https://api.mistral.ai:443/v1",
    "https://api.mistral.ai/v1/chat/completions",
  ]) {
    assert.equal(isCanonicalMistralConnection(conn({ providerSpecificData: { baseUrl } })), true);
    assert.equal(isCanonicalMistralConnection(conn({ baseUrl })), true);
  }
});

// ── Dispatch & registration ────────────────────────────────────────────────

test("getUsageForProvider dispatches mistral to the billing fetcher", async () => {
  const calls = mockMistral(() => json(EDU_BUDGET));
  const result = (await usage.getUsageForProvider(conn())) as MistralUsageResult;
  assert.equal(result.plan, "Mistral Student (EDU)");
  assert.ok(calls.some((call) => call.url === MISTRAL_BUDGET_URL));
});

test("mistral is usage-supported but never a routing preflight fetcher", () => {
  const routingList: readonly string[] = usage.USAGE_FETCHER_PROVIDERS;
  const dispatchList: readonly string[] = FETCHER_LIST;
  assert.equal(routingList.includes("mistral"), false);
  assert.equal(dispatchList.includes("mistral"), true);
  assert.equal(USAGE_SUPPORTED_PROVIDERS.includes("mistral"), true);
  assert.equal(
    providerLimits.isSupportedUsageConnection({ id: "m", provider: "mistral", authType: "apikey" }),
    true
  );
});

// ── Informational-only isolation ───────────────────────────────────────────

test("informational predicates recognize mistral (case-insensitive) but not codestral", () => {
  assert.equal(informational.isInformationalCreditProvider("mistral"), true);
  assert.equal(informational.isInformationalCreditProvider("Mistral"), true);
  assert.equal(informational.isInformationalCreditProvider(null, { provider: "MISTRAL" }), true);
  assert.equal(informational.isInformationalCreditProvider("codestral"), false);
  assert.equal(
    informational.isInformationalQuotaWindow({ quotaSource: "mistralBillingBudget" }),
    true
  );
});

test("preflight registers no mistral fetcher and always proceeds", async () => {
  generic.registerGenericQuotaFetchers();
  assert.equal(preflight.getQuotaFetcher("mistral"), undefined);
  const calls = mockMistral(() => json({ vibe_budget: pool(130, 150) }));
  const result = await preflight.preflightQuota("mistral", "conn-preflight", conn());
  assert.deepEqual(result, { proceed: true });
  assert.equal(calls.length, 0);
});

test("getSaturation returns 0 for mistral with zero billing fetches", async () => {
  sat._clearSaturationCache();
  const calls = mockMistral(() => json({ vibe_budget: pool(130, 150) }));
  try {
    for (const window of ["5h", "weekly"] as const) {
      const dim = { unit: "percent", window } as const;
      assert.equal(await sat.getSaturation("conn-sat", "mistral", dim), 0);
      assert.equal(await sat.getSaturation("conn-sat", "x", dim, { provider: "mistral" }), 0);
    }
    assert.equal(calls.length, 0);
  } finally {
    sat._clearSaturationCache();
  }
});

test("setQuotaCache ignores an exhausted Mistral payload", () => {
  quotaCache.__clearForTests();
  try {
    quotaCache.setQuotaCache("conn-cache", "mistral", {
      vibe_monthly: { remainingPercentage: 0, resetAt: RESET, quotaSource: "mistralBillingBudget" },
      api_monthly: { remainingPercentage: 0, resetAt: RESET, quotaSource: "mistralBillingBudget" },
    });
    assert.equal(quotaCache.getQuotaCache("conn-cache"), null);
    assert.equal(quotaCache.isAccountQuotaExhausted("conn-cache"), false);
  } finally {
    quotaCache.__clearForTests();
  }
});

async function seedMistralConnection(name: string, state: Record<string, unknown> = {}) {
  const created = (await providersDb.createProviderConnection({
    provider: "mistral",
    authType: "apikey",
    name,
    apiKey: KEY,
    isActive: true,
  })) as { id: string };
  if (Object.keys(state).length > 0) {
    await providersDb.updateProviderConnection(created.id, state);
  }
  return created.id;
}

for (const status of [401, 403]) {
  test(`provider-limits refresh on billing ${status} never marks the connection expired`, async () => {
    const connId = await seedMistralConnection(`mistral-${status}`);
    mockMistral(() => json({}, status));
    const { usage: live } = await providerLimits.fetchLiveProviderLimits(connId);
    assert.match(String(live.message), new RegExp(`HTTP ${status}|see_org_inference_usage`));
    const stored = (await providersDb.getProviderConnectionById(connId)) as {
      testStatus?: string;
    };
    assert.notEqual(stored.testStatus, "expired");
    assert.equal(quotaCache.getQuotaCache(connId), null);
  });
}

test("provider-limits refresh never caches Mistral windows or clears connection state", async () => {
  quotaCache.__clearForTests();
  const connId = await seedMistralConnection("mistral-state", {
    testStatus: "unavailable",
    lastError: "upstream 500",
    lastErrorType: "upstream_error",
  });
  mockMistral(() => json({ vibe_budget: pool(130, 150), api_budget: pool(0, 15) }));
  const { usage: live, connection } = await providerLimits.fetchLiveProviderLimits(connId);
  assert.equal((live.quotas as Record<string, unknown>).vibe_monthly !== undefined, true);
  assert.equal(quotaCache.getQuotaCache(connId), null, "no routing cache entry");
  assert.equal(connection.testStatus, "unavailable", "billing data must not clear state");
  const stored = (await providersDb.getProviderConnectionById(connId)) as {
    testStatus?: string;
    lastError?: string;
  };
  assert.equal(stored.testStatus, "unavailable");
  assert.equal(stored.lastError, "upstream 500");
});

// ── Kong per-minute rate-limit headers ─────────────────────────────────────

test("getRateLimitHeaderValue falls back to Kong aliases only when standard headers are absent", () => {
  const kong = headers.toPlainHeaders(
    new Headers({
      "X-RateLimit-Limit-Req-Minute": "60",
      "x-ratelimit-remaining-req-minute": "59",
      "x-ratelimit-limit-tokens-minute": "500000",
      "x-ratelimit-remaining-tokens-minute": "499000",
    })
  );
  const map = headers.STANDARD_HEADERS;
  assert.equal(headers.getRateLimitHeaderValue(kong, map, "limit"), "60");
  assert.equal(headers.getRateLimitHeaderValue(kong, map, "remaining"), "59");
  assert.equal(headers.getRateLimitHeaderValue(kong, map, "limitTokens"), "500000");
  assert.equal(headers.getRateLimitHeaderValue(kong, map, "remainingTokens"), "499000");
  assert.equal(headers.getRateLimitHeaderValue(kong, map, "reset"), null);

  const both = { ...kong, "x-ratelimit-limit-requests": "100", "x-ratelimit-limit-tokens": "9" };
  assert.equal(headers.getRateLimitHeaderValue(both, map, "limit"), "100");
  assert.equal(headers.getRateLimitHeaderValue(both, map, "limitTokens"), "9");
  assert.equal(headers.STANDARD_HEADERS.limit, "x-ratelimit-limit-requests");
});

test("updateFromHeaders learns the RPM limit from Kong headers end-to-end", async () => {
  await rlm.__resetRateLimitManagerForTests();
  try {
    rlm.enableRateLimitProtection("conn-kong");
    rlm.updateFromHeaders(
      "mistral",
      "conn-kong",
      new Headers({
        "x-ratelimit-limit-req-minute": "60",
        "x-ratelimit-remaining-req-minute": "3",
      }),
      200,
      "mistral-large-latest"
    );
    const learned = Object.values(rlm.getLearnedLimits()) as Array<{
      provider: string;
      connectionId: string;
      limit?: number;
      remaining?: number;
    }>;
    const entry = learned.find((item) => item.connectionId === "conn-kong");
    assert.equal(entry?.provider, "mistral");
    assert.equal(entry?.limit, 60);
    assert.equal(entry?.remaining, 3);

    rlm.updateFromHeaders(
      "openai",
      "conn-kong",
      new Headers({
        "x-ratelimit-limit-requests": "100",
        "x-ratelimit-remaining-requests": "90",
        "x-ratelimit-limit-req-minute": "60",
        "x-ratelimit-remaining-req-minute": "3",
      }),
      200,
      "gpt-x"
    );
    const standard = (
      Object.values(rlm.getLearnedLimits()) as Array<{ provider: string; limit?: number }>
    ).find((item) => item.provider === "openai");
    assert.equal(standard?.limit, 100, "standard headers keep priority");
  } finally {
    await rlm.__resetRateLimitManagerForTests();
  }
});
