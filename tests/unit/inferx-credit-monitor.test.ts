import test from "node:test";
import assert from "node:assert/strict";

import {
  INFERX_MISSING_COOKIE_MESSAGE,
  INFERX_MISSING_TENANT_MESSAGE,
  INFERX_SESSION_EXPIRED_MESSAGE,
  buildInferxBillingSummaryUrl,
  getInferxUsage,
  normalizeInferxCookieHeader,
  resolveInferxSessionCookie,
  resolveInferxTenantId,
} from "../../open-sse/services/usage/inferx.ts";
import { getUsageForProvider } from "../../open-sse/services/usage.ts";
import { parseQuotaData } from "../../src/app/(dashboard)/dashboard/usage/components/ProviderLimits/quotaParsing.ts";
import { sanitizeProviderSpecificDataForResponse } from "../../src/lib/providers/requestDefaults.ts";
import {
  buildProviderOptions,
  compareQuotaConnections,
  matchesProviderFilter,
} from "../../src/app/(dashboard)/dashboard/usage/components/ProviderLimits/utils.tsx";
import {
  PROVIDER_LABEL,
  PROVIDER_ORDER,
} from "../../src/app/(dashboard)/dashboard/usage/components/ProviderLimits/constants.ts";
import {
  getQuotaProviderKey,
  isQuotaDashboardConnection,
  supportsProviderQuota,
} from "../../src/shared/utils/providerQuotaVisibility.ts";

/**
 * InferX credit monitor — the billing-summary fetcher only talks to the fixed
 * trusted host with the session cookie, converts cents to dollars, and surfaces
 * every failure (redirect, 401/403, malformed payload, network error) as a
 * `{ message }` instead of a zero balance.
 */

const BILLING_URL_PREFIX = "https://model.inferx.net/proxy1/tenant/";
const INFERX_ENV_KEYS = [
  "OMNIROUTE_INFERX_TENANT_ID",
  "INFERX_TENANT_ID",
  "OMNIROUTE_INFERX_SESSION_COOKIE",
  "INFERX_SESSION_COOKIE",
] as const;

const originalFetch = globalThis.fetch;
const originalEnv: Record<string, string | undefined> = {};

interface FetchCall {
  url: string;
  init: RequestInit;
}

test.beforeEach(() => {
  // Isolate from any InferX credentials in the developer's shell.
  for (const key of INFERX_ENV_KEYS) {
    originalEnv[key] = process.env[key];
    delete process.env[key];
  }
});

test.afterEach(() => {
  globalThis.fetch = originalFetch;
  for (const key of INFERX_ENV_KEYS) {
    if (originalEnv[key] === undefined) delete process.env[key];
    else process.env[key] = originalEnv[key];
  }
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

function billingResponse(body: unknown, contentType = "application/json") {
  return new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status: 200,
    headers: { "content-type": contentType },
  });
}

function connection(providerSpecificData: Record<string, unknown>, provider = "inferx") {
  return { id: `conn-${provider}`, provider, providerSpecificData };
}

const VALID_DATA = { inferxTenantId: "tenant-123_abc", inferxSessionCookie: "session=secret-abc" };

function headerValue(init: RequestInit, name: string): string | undefined {
  const headers = init.headers as Record<string, string>;
  return headers[name];
}

function firstQuota(result: any) {
  const quotas = Object.values(result.quotas ?? {}) as any[];
  assert.equal(quotas.length, 1);
  return quotas[0];
}

// ── Cents-to-dollars conversion ─────────────────────────────────────────────

test("converts cents to dollars for balance, used and total", async () => {
  mockFetch(() =>
    billingResponse({
      balance_cents: 12345,
      used_cents: 2500,
      total_credits_cents: 14845,
      currency: "USD",
      quota_exceeded: false,
    })
  );

  const result: any = await getInferxUsage(connection(VALID_DATA));
  const quota = firstQuota(result);

  assert.equal(quota.remaining, 123.45);
  assert.equal(quota.used, 25);
  assert.equal(quota.total, 148.45);
  assert.equal(quota.currency, "USD");
  assert.equal(result.balanceUsd, 123.45);
  assert.equal(result.limitReached, false);
  assert.ok(quota.remainingPercentage > 0 && quota.remainingPercentage <= 100);
});

test("zero balance with quota_exceeded: true is limitReached with 0% remaining", async () => {
  mockFetch(() =>
    billingResponse({
      balance_cents: 0,
      used_cents: 1000,
      total_credits_cents: 1000,
      currency: "USD",
      quota_exceeded: true,
    })
  );

  const result: any = await getInferxUsage(connection(VALID_DATA));
  const quota = firstQuota(result);

  assert.equal(quota.remaining, 0);
  assert.equal(result.limitReached, true);
  assert.equal(quota.remainingPercentage, 0);
  assert.equal(result.plan, "InferX (Quota Exceeded)");
});

test("zero balance with quota_exceeded: false is still limitReached", async () => {
  mockFetch(() =>
    billingResponse({
      balance_cents: 0,
      used_cents: 500,
      total_credits_cents: 500,
      quota_exceeded: false,
    })
  );

  const result: any = await getInferxUsage(connection(VALID_DATA));
  const quota = firstQuota(result);

  assert.equal(quota.remaining, 0);
  assert.equal(result.limitReached, true);
  assert.equal(quota.remainingPercentage, 0);
});

// ── text/plain Content-Type ────────────────────────────────────────────────

test("parses a JSON body served with text/plain Content-Type", async () => {
  mockFetch(() =>
    billingResponse(
      '{"balance_cents":500,"used_cents":100,"total_credits_cents":600,"currency":"USD","quota_exceeded":false}',
      "text/plain"
    )
  );

  const result: any = await getInferxUsage(connection(VALID_DATA));
  assert.equal(result.message, undefined);
  assert.equal(firstQuota(result).remaining, 5);
});

// ── Malformed JSON and missing/invalid fields ──────────────────────────────

for (const [label, body] of [
  ["plain text", "Internal error"],
  ["HTML", "<!doctype html><html><body>Login</body></html>"],
] as const) {
  test(`non-JSON ${label} body returns an error, never a zero balance`, async () => {
    mockFetch(() => billingResponse(body, "text/html"));
    const result: any = await getInferxUsage(connection(VALID_DATA));
    assert.equal(typeof result.message, "string");
    assert.match(result.message, /non-JSON/);
    assert.equal(result.quotas, undefined);
  });
}

for (const [label, payload] of [
  ["missing balance_cents", { used_cents: 0, total_credits_cents: 0 }],
  ["string balance_cents", { balance_cents: "100", used_cents: 0, total_credits_cents: 100 }],
  ["negative balance_cents", { balance_cents: -5, used_cents: 0, total_credits_cents: 100 }],
  ["negative used_cents", { balance_cents: 5, used_cents: -1, total_credits_cents: 100 }],
] as const) {
  test(`${label} returns an error, never a zero balance`, async () => {
    mockFetch(() => billingResponse(payload));
    const result: any = await getInferxUsage(connection(VALID_DATA));
    assert.equal(typeof result.message, "string");
    assert.match(result.message, /missing a valid/);
    assert.equal(result.quotas, undefined);
  });
}

// ── Expired session and redirects ──────────────────────────────────────────

test("HTTP 302 redirect to /login returns the expired-session message", async () => {
  const calls = mockFetch(
    () =>
      new Response(null, {
        status: 302,
        headers: { location: "https://model.inferx.net/login" },
      })
  );

  const result: any = await getInferxUsage(connection(VALID_DATA));
  assert.equal(result.message, INFERX_SESSION_EXPIRED_MESSAGE);
  assert.equal(result.quotas, undefined);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].init.redirect, "manual");
});

for (const status of [401, 403]) {
  test(`HTTP ${status} returns the expired-session message`, async () => {
    mockFetch(() => new Response("unauthorized", { status }));
    const result: any = await getInferxUsage(connection(VALID_DATA));
    assert.equal(result.message, INFERX_SESSION_EXPIRED_MESSAGE);
    assert.equal(result.quotas, undefined);
  });
}

test("fetch is issued with redirect: manual", async () => {
  const calls = mockFetch(() =>
    billingResponse({ balance_cents: 1, used_cents: 0, total_credits_cents: 1 })
  );
  await getInferxUsage(connection(VALID_DATA));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].init.redirect, "manual");
  assert.equal(calls[0].init.method, "GET");
});

// ── Fixed trusted host ──────────────────────────────────────────────────────

test("cookie is only sent to the fixed model.inferx.net billing URL", async () => {
  const calls = mockFetch(() =>
    billingResponse({ balance_cents: 1, used_cents: 0, total_credits_cents: 1 })
  );

  // A compatible node pointed at a different InferX subdomain must still hit the trusted host.
  await getInferxUsage(
    connection(
      { ...VALID_DATA, baseUrl: "https://evil.inferx.net/v1" },
      "openai-compatible-chat-123"
    )
  );

  assert.equal(calls.length, 1);
  assert.ok(calls[0].url.startsWith(BILLING_URL_PREFIX));
  assert.equal(calls[0].url, `${BILLING_URL_PREFIX}tenant-123_abc/billing-summary`);
  assert.equal(new URL(calls[0].url).hostname, "model.inferx.net");
  assert.equal(headerValue(calls[0].init, "Cookie"), "session=secret-abc");
});

// ── Tenant ID validation and configuration ─────────────────────────────────

test("valid tenant ID with letters, digits, hyphen and underscore is accepted", () => {
  assert.equal(
    buildInferxBillingSummaryUrl("tenant-123_abc"),
    `${BILLING_URL_PREFIX}tenant-123_abc/billing-summary`
  );
});

for (const tenantId of ["../../etc", "tenant/foo", "tenant?x=1", "tenant#frag", "ten ant"]) {
  test(`tenant ID ${JSON.stringify(tenantId)} is rejected without any fetch`, async () => {
    const calls = mockFetch(() => billingResponse({}));
    const result: any = await getInferxUsage(
      connection({ inferxTenantId: tenantId, inferxSessionCookie: "session=abc" })
    );
    assert.match(result.message, /tenant ID is invalid/);
    assert.equal(calls.length, 0);
    assert.equal(buildInferxBillingSummaryUrl(tenantId), null);
  });
}

test("missing tenant ID returns INFERX_MISSING_TENANT_MESSAGE without fetching", async () => {
  const calls = mockFetch(() => billingResponse({}));
  const result: any = await getInferxUsage(connection({ inferxSessionCookie: "session=abc" }), {
    env: {},
  });
  assert.equal(result.message, INFERX_MISSING_TENANT_MESSAGE);
  assert.equal(calls.length, 0);
});

test("tenant ID resolves from providerSpecificData, then env fallbacks", () => {
  assert.equal(
    resolveInferxTenantId({ inferxTenantId: " from-psd " }, { INFERX_TENANT_ID: "from-env" }),
    "from-psd"
  );
  assert.equal(
    resolveInferxTenantId({}, { OMNIROUTE_INFERX_TENANT_ID: "omni", INFERX_TENANT_ID: "plain" }),
    "omni"
  );
  assert.equal(resolveInferxTenantId(undefined, { INFERX_TENANT_ID: "plain" }), "plain");
  assert.equal(resolveInferxTenantId({}, {}), "");
});

test("getInferxUsage uses env fallbacks for tenant ID and cookie", async () => {
  const calls = mockFetch(() =>
    billingResponse({ balance_cents: 200, used_cents: 0, total_credits_cents: 200 })
  );
  const result: any = await getInferxUsage(connection({}), {
    env: { INFERX_TENANT_ID: "env-tenant", INFERX_SESSION_COOKIE: "env-token" },
  });
  assert.equal(firstQuota(result).remaining, 2);
  assert.equal(calls[0].url, `${BILLING_URL_PREFIX}env-tenant/billing-summary`);
  assert.equal(headerValue(calls[0].init, "Cookie"), "session=env-token");
});

// ── Session cookie validation and normalization ────────────────────────────

test("missing cookie returns INFERX_MISSING_COOKIE_MESSAGE without fetching", async () => {
  const calls = mockFetch(() => billingResponse({}));
  const result: any = await getInferxUsage(connection({ inferxTenantId: "t1" }), { env: {} });
  assert.equal(result.message, INFERX_MISSING_COOKIE_MESSAGE);
  assert.equal(calls.length, 0);
});

test("cookie containing CR/LF is rejected without fetching", async () => {
  const calls = mockFetch(() => billingResponse({}));
  const result: any = await getInferxUsage(
    connection({ inferxTenantId: "t1", inferxSessionCookie: "session=abc\r\nX-Injected: 1" })
  );
  assert.match(result.message, /invalid characters/);
  assert.equal(calls.length, 0);
  assert.equal(normalizeInferxCookieHeader("abc\r\nX-Injected: 1"), null);
});

test("bare token is sent as session=<token>; session=<token> is kept as-is", async () => {
  assert.equal(normalizeInferxCookieHeader("mytoken"), "session=mytoken");
  assert.equal(normalizeInferxCookieHeader("session=mytoken"), "session=mytoken");
  assert.equal(normalizeInferxCookieHeader("Cookie: session=mytoken"), "session=mytoken");

  for (const raw of ["mytoken", "session=mytoken"]) {
    const calls = mockFetch(() =>
      billingResponse({ balance_cents: 1, used_cents: 0, total_credits_cents: 1 })
    );
    await getInferxUsage(connection({ inferxTenantId: "t1", inferxSessionCookie: raw }));
    assert.equal(headerValue(calls[0].init, "Cookie"), "session=mytoken");
  }
});

test("session cookie resolves from providerSpecificData, then env fallbacks", () => {
  assert.equal(
    resolveInferxSessionCookie({ inferxSessionCookie: "psd" }, { INFERX_SESSION_COOKIE: "env" }),
    "psd"
  );
  assert.equal(resolveInferxSessionCookie({ inferxCookie: "legacy" }, {}), "legacy");
  assert.equal(
    resolveInferxSessionCookie(
      {},
      { OMNIROUTE_INFERX_SESSION_COOKIE: "omni", INFERX_SESSION_COOKIE: "plain" }
    ),
    "omni"
  );
  assert.equal(resolveInferxSessionCookie({}, { INFERX_SESSION_COOKIE: "plain" }), "plain");
  assert.equal(resolveInferxSessionCookie({}, {}), "");
});

// ── Network failure and timeout ────────────────────────────────────────────

test("network failure returns a descriptive error, never a zero balance", async () => {
  mockFetch(() => {
    throw new TypeError("fetch failed: ECONNREFUSED");
  });
  const result: any = await getInferxUsage(connection(VALID_DATA));
  assert.match(result.message, /request failed/);
  assert.equal(result.quotas, undefined);
});

for (const name of ["AbortError", "TimeoutError"]) {
  test(`${name} returns a timeout error, never a zero balance`, async () => {
    mockFetch(() => {
      throw new DOMException("The operation was aborted.", name);
    });
    const result: any = await getInferxUsage(connection(VALID_DATA));
    assert.equal(result.message, "InferX billing summary request timed out.");
    assert.equal(result.quotas, undefined);
  });
}

// ── Credential non-leakage ─────────────────────────────────────────────────

test("sanitizeProviderSpecificDataForResponse strips InferX cookies", () => {
  const sanitized = sanitizeProviderSpecificDataForResponse({
    inferxTenantId: "t1",
    inferxSessionCookie: "session=secret",
    inferxCookie: "session=legacy-secret",
  });
  assert.deepEqual(sanitized, { inferxTenantId: "t1" });
});

test("error messages never contain the session cookie value", async () => {
  const secret = "super-secret-cookie-value-42";
  const scenarios: Array<() => Response> = [
    () => {
      throw new TypeError(`fetch failed`);
    },
    () => new Response(null, { status: 302, headers: { location: "/login" } }),
    () => new Response("denied", { status: 401 }),
    () => new Response("oops", { status: 500 }),
    () => billingResponse("not json", "text/plain"),
    () => billingResponse({ balance_cents: "x" }),
  ];

  for (const scenario of scenarios) {
    mockFetch(scenario);
    const result: any = await getInferxUsage(
      connection({ inferxTenantId: "t1", inferxSessionCookie: `session=${secret}` })
    );
    assert.equal(typeof result.message, "string");
    assert.ok(!result.message.includes(secret), `message leaked cookie: ${result.message}`);
  }

  const injected: any = await getInferxUsage(
    connection({ inferxTenantId: "t1", inferxSessionCookie: `${secret}\n` + "x" })
  );
  assert.ok(!injected.message.includes(secret));
});

// ── Provider selection & dispatch ──────────────────────────────────────────

test("getUsageForProvider dispatches the first-class inferx provider to the InferX fetcher", async () => {
  const calls = mockFetch(() =>
    billingResponse({ balance_cents: 1000, used_cents: 0, total_credits_cents: 1000 })
  );
  const result: any = await getUsageForProvider({
    provider: "inferx",
    providerSpecificData: { inferxTenantId: "t1", inferxSessionCookie: "c1" },
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, `${BILLING_URL_PREFIX}t1/billing-summary`);
  assert.equal(headerValue(calls[0].init, "Cookie"), "session=c1");
  assert.equal(firstQuota(result).remaining, 10);
});

test("getUsageForProvider dispatches an InferX compatible node to the InferX fetcher", async () => {
  const calls = mockFetch(() =>
    billingResponse({ balance_cents: 750, used_cents: 250, total_credits_cents: 1000 })
  );
  const result: any = await getUsageForProvider({
    provider: "openai-compatible-chat-123",
    providerSpecificData: {
      baseUrl: "https://model.inferx.net/v1",
      inferxTenantId: "t1",
      inferxSessionCookie: "c1",
    },
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, `${BILLING_URL_PREFIX}t1/billing-summary`);
  assert.equal(firstQuota(result).remaining, 7.5);
});

test("unrelated providers are not routed to the InferX fetcher", async () => {
  const calls = mockFetch(
    () =>
      new Response(
        JSON.stringify({
          is_available: true,
          balance_infos: [{ currency: "USD", total_balance: "1.00" }],
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      )
  );

  const openai: any = await getUsageForProvider({
    id: "openai-1",
    provider: "openai",
    apiKey: "sk-test",
    providerSpecificData: { inferxSessionCookie: "c1" },
  });
  assert.equal(openai.message, "Usage API not implemented for openai");

  await getUsageForProvider({ id: "deepseek-1", provider: "deepseek", apiKey: "sk-test" });

  // A compatible node pointed elsewhere (no InferX tenant) is not InferX either.
  const otherCompat: any = await getUsageForProvider({
    provider: "openai-compatible-chat-456",
    providerSpecificData: { baseUrl: "https://api.example.com/v1" },
  });
  assert.match(otherCompat.message, /Usage API not implemented/);

  for (const call of calls) {
    assert.ok(!call.url.includes("inferx.net"), `unexpected InferX fetch: ${call.url}`);
  }
});

// ── Dashboard quota parser ─────────────────────────────────────────────────

test("parseQuotaData renders the InferX balance as a USD credits row", async () => {
  mockFetch(() =>
    billingResponse({
      balance_cents: 12345,
      used_cents: 2500,
      total_credits_cents: 14845,
      currency: "USD",
      quota_exceeded: false,
    })
  );
  const usage = await getInferxUsage(connection(VALID_DATA));
  const rows: any[] = parseQuotaData("inferx", usage);

  assert.equal(rows.length, 1);
  const [row] = rows;
  assert.equal(row.isCredits, true);
  assert.equal(row.currency, "USD");
  assert.equal(row.creditCount, 123.45);
  assert.equal(row.remaining, 123.45);
  assert.equal(row.used, 25);
  assert.equal(row.total, 148.45);
  assert.equal(typeof row.remainingPercentage, "number");
  assert.ok(row.remainingPercentage > 0 && row.remainingPercentage <= 100);
});

test("parseQuotaData returns no rows for an InferX error so the top-level message renders", () => {
  // Widgets/cards only show `data.message` (and its recovery hint) when there are
  // no quota rows — a fabricated "error" row would render as "error: 0% left".
  for (const message of [
    INFERX_SESSION_EXPIRED_MESSAGE,
    INFERX_MISSING_TENANT_MESSAGE,
    INFERX_MISSING_COOKIE_MESSAGE,
  ]) {
    assert.deepEqual(parseQuotaData("inferx", { message }), []);
  }
});

test("built-in and compatible InferX fetch errors both yield [] with the message intact", async () => {
  // Expired session: the billing host redirects to login.
  mockFetch(() => new Response(null, { status: 302, headers: { location: "/login" } }));
  const builtIn: any = await getUsageForProvider(connection(VALID_DATA));
  const compatProvider = "openai-compatible-chat-123";
  const compat: any = await getUsageForProvider(
    connection({ ...VALID_DATA, baseUrl: "https://model.inferx.net/v1" }, compatProvider)
  );
  // Missing credentials (no tenant/cookie on the connection or in env).
  const missing: any = await getUsageForProvider(
    connection({ baseUrl: "https://model.inferx.net/v1" }, compatProvider)
  );

  for (const [provider, usage, message] of [
    ["inferx", builtIn, INFERX_SESSION_EXPIRED_MESSAGE],
    [compatProvider, compat, INFERX_SESSION_EXPIRED_MESSAGE],
    [compatProvider, missing, INFERX_MISSING_TENANT_MESSAGE],
  ] as const) {
    assert.equal(usage.message, message);
    assert.deepEqual(parseQuotaData(provider, usage), [], `${provider}: no fabricated quota row`);
  }
});

test("parseQuotaData renders a compatible-node InferX usage result as a credits row", async () => {
  mockFetch(() =>
    billingResponse({ balance_cents: 500, used_cents: 500, total_credits_cents: 1000 })
  );
  const usage = await getUsageForProvider({
    provider: "openai-compatible-chat-123",
    providerSpecificData: {
      baseUrl: "https://model.inferx.net/v1",
      inferxTenantId: "t1",
      inferxSessionCookie: "c1",
    },
  });
  const rows: any[] = parseQuotaData("openai-compatible-chat-123", usage);

  assert.equal(rows.length, 1);
  assert.equal(rows[0].isCredits, true);
  assert.equal(rows[0].currency, "USD");
  assert.equal(rows[0].creditCount, 5);
  assert.equal(rows[0].used, 5);
  assert.equal(rows[0].total, 10);
  assert.equal(rows[0].remainingPercentage, 50);
});

// ── Multiple connections ───────────────────────────────────────────────────

test("multiple InferX connections keep their own tenant scope and balance", async () => {
  const balances: Record<string, number> = { "tenant-a": 1111, "tenant-b": 9999 };
  const calls = mockFetch((url) => {
    const tenant = url.slice(BILLING_URL_PREFIX.length).split("/")[0];
    return billingResponse({
      balance_cents: balances[tenant],
      used_cents: 0,
      total_credits_cents: balances[tenant],
    });
  });

  const [a, b]: any[] = await Promise.all([
    getInferxUsage(connection({ inferxTenantId: "tenant-a", inferxSessionCookie: "cookie-a" })),
    getInferxUsage(connection({ inferxTenantId: "tenant-b", inferxSessionCookie: "cookie-b" })),
  ]);

  assert.equal(firstQuota(a).remaining, 11.11);
  assert.equal(firstQuota(b).remaining, 99.99);

  const byTenant = new Map(
    calls.map((call) => [
      call.url.slice(BILLING_URL_PREFIX.length).split("/")[0],
      headerValue(call.init, "Cookie"),
    ])
  );
  assert.equal(byTenant.get("tenant-a"), "session=cookie-a");
  assert.equal(byTenant.get("tenant-b"), "session=cookie-b");
});

// ── Routing: legacy compatible nodes with prefix "inferx" (review t_fffe3ac6 P1) ──
// `inferx` became a built-in REGISTRY id after operators had already created
// openai-compatible nodes with prefix "inferx". Such a node must keep owning the
// prefix (its credentials and custom base URL), and only when none exists does
// `inferx/...` resolve to the built-in provider. Other reserved prefixes stay
// guarded against compatible-node shadowing.
//
// These tests write to the provider-node table. The DB lands in a throwaway dir:
// tests/_setup/isolateDataDir.ts under `npm test`, or the test-context DATA_DIR
// fallback (src/lib/dataPaths.ts, #10428) for single-file runs. Every node is
// deleted again in `withCompatibleNode`.

async function loadRoutingModules() {
  const providersDb = await import("../../src/lib/db/providers.ts");
  const { getModelInfo } = await import("../../src/sse/services/model.ts");
  const { getProviderPrefixIndex } = await import("../../src/lib/providerNodePrefixes.ts");
  return { providersDb, getModelInfo, getProviderPrefixIndex };
}

async function withCompatibleNode(
  node: { id: string; prefix: string; baseUrl?: string },
  run: () => Promise<void>
) {
  const { providersDb } = await loadRoutingModules();
  await providersDb.createProviderNode({
    type: "openai-compatible",
    name: `Compatible ${node.prefix}`,
    apiType: "chat",
    baseUrl: "https://model.inferx.net/v1",
    chatPath: "/v1/chat/completions",
    modelsPath: "/v1/models",
    ...node,
  });
  try {
    await run();
  } finally {
    await providersDb.deleteProviderNode(node.id);
  }
}

test("inferx/<model> resolves to the built-in inferx provider when no compatible node owns the prefix", async () => {
  const { getModelInfo } = await loadRoutingModules();
  const info = (await getModelInfo("inferx/llama-3-70b")) as { provider?: string };
  assert.equal(info.provider, "inferx");
});

test("a legacy openai-compatible node with prefix=inferx keeps resolving to that node", async () => {
  const nodeId = "openai-compatible-chat-legacy-inferx";
  await withCompatibleNode(
    { id: nodeId, prefix: "inferx", baseUrl: "https://custom.inferx.net/tenant-x/v1" },
    async () => {
      const { getModelInfo } = await loadRoutingModules();
      const info = (await getModelInfo("inferx/llama-3-70b")) as {
        provider?: string;
        model?: string;
      };
      assert.equal(info.provider, nodeId, "existing node must not be hijacked by the built-in");
      assert.equal(info.model, "llama-3-70b");
    }
  );
  // Once the legacy node is gone the built-in provider answers again.
  const { getModelInfo } = await loadRoutingModules();
  const after = (await getModelInfo("inferx/llama-3-70b")) as { provider?: string };
  assert.equal(after.provider, "inferx");
});

test("other reserved prefixes (tokenrouter, cf) are still not shadowed by compatible nodes", async () => {
  const tokenrouterNodeId = "openai-compatible-chat-tokenrouter-collision";
  const cfNodeId = "openai-compatible-chat-cf-collision";
  await withCompatibleNode({ id: tokenrouterNodeId, prefix: "tokenrouter" }, async () => {
    await withCompatibleNode({ id: cfNodeId, prefix: "cf" }, async () => {
      const { getModelInfo } = await loadRoutingModules();
      const tokenrouter = (await getModelInfo("tokenrouter/some-model")) as { provider?: string };
      assert.notEqual(tokenrouter.provider, tokenrouterNodeId);
      const cf = (await getModelInfo("cf/@cf/black-forest-labs/flux-2-klein-9b")) as {
        provider?: string;
      };
      assert.equal(cf.provider, "cloudflare-ai");
    });
  });
});

test("getProviderPrefixIndex treats a legacy inferx node as unique while cf stays reserved", async () => {
  const inferxNodeId = "openai-compatible-chat-index-inferx";
  const cfNodeId = "openai-compatible-chat-index-cf";
  await withCompatibleNode({ id: inferxNodeId, prefix: "inferx" }, async () => {
    await withCompatibleNode({ id: cfNodeId, prefix: "cf" }, async () => {
      const { getProviderPrefixIndex } = await loadRoutingModules();
      const index = await getProviderPrefixIndex();
      assert.deepEqual(index.entries.get("inferx"), {
        prefix: "inferx",
        status: "unique",
        nodeId: inferxNodeId,
      });
      assert.equal(index.prefixToNode.get("inferx"), inferxNodeId);
      assert.ok(index.eligibleNodeIds.has(inferxNodeId));
      assert.deepEqual(index.entries.get("cf"), { prefix: "cf", status: "reserved" });
      assert.equal(index.eligibleNodeIds.has(cfNodeId), false);
    });
  });
});

// ── Dashboard eligibility & rendering (review t_fffe3ac6 P2) ──────────────────

const INFERX_COMPAT_BY_URL = {
  id: "conn-inferx-compat-url",
  provider: "openai-compatible-chat-11111111",
  authType: "apikey",
  name: "InferX via compatible node",
  providerSpecificData: { baseUrl: "https://model.inferx.net/v1" },
};
const INFERX_COMPAT_BY_TENANT = {
  id: "conn-inferx-compat-tenant",
  provider: "openai-compatible-chat-22222222",
  authType: "api_key",
  name: "InferX via tenant id",
  providerSpecificData: { baseUrl: "https://proxy.example.com/v1", inferxTenantId: "tenant-1" },
};
const INFERX_FIRST_CLASS = {
  id: "conn-inferx-builtin",
  provider: "inferx",
  authType: "apikey",
  name: "InferX built-in",
  providerSpecificData: {},
};
const GENERIC_COMPAT = {
  id: "conn-generic-compat",
  provider: "openai-compatible-chat-33333333",
  authType: "apikey",
  name: "Generic compatible",
  providerSpecificData: { baseUrl: "https://api.example.com/v1" },
};
const LOOKALIKE_COMPAT = {
  id: "conn-lookalike-compat",
  provider: "openai-compatible-chat-44444444",
  authType: "apikey",
  name: "Lookalike host",
  providerSpecificData: { baseUrl: "https://inferx.net.evil.example/v1" },
};

async function loadIsSupportedUsageConnection() {
  const { isSupportedUsageConnection } = await import("../../src/lib/usage/providerLimits.ts");
  return isSupportedUsageConnection as (connection: unknown) => boolean;
}

test("isSupportedUsageConnection accepts InferX compatible nodes (inferx.net base URL or tenant ID)", async () => {
  const isSupportedUsageConnection = await loadIsSupportedUsageConnection();
  assert.equal(isSupportedUsageConnection(INFERX_COMPAT_BY_URL), true);
  assert.equal(isSupportedUsageConnection(INFERX_COMPAT_BY_TENANT), true);
  // An OAuth-typed compatible connection is not an API-key InferX account.
  assert.equal(isSupportedUsageConnection({ ...INFERX_COMPAT_BY_URL, authType: "oauth" }), false);
});

test("isSupportedUsageConnection accepts the first-class inferx provider", async () => {
  const isSupportedUsageConnection = await loadIsSupportedUsageConnection();
  assert.equal(isSupportedUsageConnection(INFERX_FIRST_CLASS), true);
});

test("isSupportedUsageConnection rejects compatible nodes on non-InferX hosts without a tenant ID", async () => {
  const isSupportedUsageConnection = await loadIsSupportedUsageConnection();
  assert.equal(isSupportedUsageConnection(GENERIC_COMPAT), false);
  assert.equal(isSupportedUsageConnection(LOOKALIKE_COMPAT), false);
  assert.equal(
    isSupportedUsageConnection({
      ...GENERIC_COMPAT,
      providerSpecificData: { ...GENERIC_COMPAT.providerSpecificData, inferxTenantId: "  " },
    }),
    false
  );
});

test("supportsProviderQuota recognizes InferX connections and keeps generic compatible nodes out", () => {
  assert.equal(supportsProviderQuota("inferx"), true);
  assert.equal(supportsProviderQuota("codex"), true);
  // Without a connection only the static list applies.
  assert.equal(supportsProviderQuota(INFERX_COMPAT_BY_URL.provider), false);
  assert.equal(supportsProviderQuota(INFERX_COMPAT_BY_URL.provider, INFERX_COMPAT_BY_URL), true);
  // The provider page passes its own id; the connection's provider may be omitted.
  assert.equal(
    supportsProviderQuota(INFERX_COMPAT_BY_TENANT.provider, {
      providerSpecificData: INFERX_COMPAT_BY_TENANT.providerSpecificData,
    }),
    true
  );
  assert.equal(supportsProviderQuota(GENERIC_COMPAT.provider, GENERIC_COMPAT), false);
  assert.equal(supportsProviderQuota(LOOKALIKE_COMPAT.provider, LOOKALIKE_COMPAT), false);
  assert.equal(supportsProviderQuota("openai", { provider: "openai" }), false);
});

test("isQuotaDashboardConnection includes InferX connections and excludes generic compatible nodes", () => {
  assert.equal(isQuotaDashboardConnection(INFERX_COMPAT_BY_URL), true);
  assert.equal(isQuotaDashboardConnection(INFERX_COMPAT_BY_TENANT), true);
  assert.equal(isQuotaDashboardConnection(INFERX_FIRST_CLASS), true);
  assert.equal(isQuotaDashboardConnection(GENERIC_COMPAT), false);
  assert.equal(isQuotaDashboardConnection(LOOKALIKE_COMPAT), false);
  assert.equal(isQuotaDashboardConnection({ ...INFERX_COMPAT_BY_URL, authType: "oauth" }), false);
  // Static-list behaviour is unchanged.
  assert.equal(isQuotaDashboardConnection({ provider: "codex", authType: "oauth" }), true);
  assert.equal(isQuotaDashboardConnection({ provider: "codex", authType: "api_key" }), false);
  assert.equal(isQuotaDashboardConnection({ provider: "openai", authType: "apikey" }), false);
});

test("InferX compatible nodes group, filter and label under InferX", () => {
  assert.equal(PROVIDER_LABEL.inferx, "InferX");
  assert.equal(PROVIDER_ORDER.inferx, 18);

  assert.equal(getQuotaProviderKey(INFERX_COMPAT_BY_URL), "inferx");
  assert.equal(getQuotaProviderKey(INFERX_COMPAT_BY_TENANT), "inferx");
  assert.equal(getQuotaProviderKey(INFERX_FIRST_CLASS), "inferx");
  assert.equal(getQuotaProviderKey(GENERIC_COMPAT), GENERIC_COMPAT.provider);

  const conns = [INFERX_COMPAT_BY_URL, INFERX_FIRST_CLASS, INFERX_COMPAT_BY_TENANT];
  assert.deepEqual(buildProviderOptions([...conns, { provider: "codex" }]), ["codex", "inferx"]);
  for (const conn of conns) assert.equal(matchesProviderFilter(conn, "inferx"), true);
  assert.equal(matchesProviderFilter(INFERX_COMPAT_BY_URL, INFERX_COMPAT_BY_URL.provider), false);
  assert.equal(matchesProviderFilter(GENERIC_COMPAT, "inferx"), false);

  // Every InferX connection sorts into the ranked InferX slot (after grok-cli).
  const grok = { id: "g", provider: "grok-cli", name: "g" };
  const sorted = [...conns, grok].sort((a, b) =>
    compareQuotaConnections(a, b, { providerOrder: PROVIDER_ORDER, providerLabels: PROVIDER_LABEL })
  );
  assert.equal(sorted[0], grok);
  assert.deepEqual(
    sorted.slice(1).map((c) => getQuotaProviderKey(c)),
    ["inferx", "inferx", "inferx"]
  );
});

// ── Routing isolation: InferX balance is informational-only (review t_c5e6c123 P2) ──

async function loadSaturationModules() {
  const sat = await import("../../src/lib/quota/saturationSignals.ts");
  const combo = await import("../../open-sse/services/combo/quotaStrategies.ts");
  return { sat, combo };
}

const SATURATION_DIMS = [
  { unit: "percent", window: "5h" },
  { unit: "percent", window: "weekly" },
] as const;

/** A zero-balance, quota-exceeded InferX credit result (would read as 100% used). */
function exhaustedInferxBilling() {
  return billingResponse({
    balance_cents: 0,
    used_cents: 1000,
    total_credits_cents: 1000,
    currency: "USD",
    quota_exceeded: true,
  });
}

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

test("getSaturation returns 0 for built-in inferx even with an exhausted env-configured balance", async () => {
  const { sat } = await loadSaturationModules();
  sat._clearSaturationCache();
  process.env.INFERX_TENANT_ID = "tenant-env";
  process.env.INFERX_SESSION_COOKIE = "session=env-cookie";
  const calls = mockFetch(() => exhaustedInferxBilling());
  try {
    // Premise: the usage service itself reports the account as exhausted.
    const usage: any = await getUsageForProvider({ id: "conn-inferx-env", provider: "inferx" });
    assert.equal(usage.limitReached, true);
    assert.equal(usage.plan, "InferX (Quota Exceeded)");
    const fetchesBefore = calls.length;

    for (const dim of SATURATION_DIMS) {
      assert.equal(await sat.getSaturation("conn-inferx-env", "inferx", dim), 0);
    }
    // The balance is never even fetched on the routing path.
    assert.equal(calls.length, fetchesBefore);
  } finally {
    sat._clearSaturationCache();
  }
});

test("getSaturation returns 0 for InferX compatible connections", async () => {
  const { sat } = await loadSaturationModules();
  sat._clearSaturationCache();
  const calls = mockFetch(() => exhaustedInferxBilling());
  try {
    for (const conn of [INFERX_COMPAT_BY_URL, INFERX_COMPAT_BY_TENANT]) {
      const withCreds = {
        ...conn,
        providerSpecificData: { ...conn.providerSpecificData, ...VALID_DATA },
      };
      for (const dim of SATURATION_DIMS) {
        assert.equal(await sat.getSaturation(conn.id, conn.provider, dim, withCreds), 0);
      }
    }
    assert.equal(calls.length, 0, "no InferX billing fetch on the routing path");
  } finally {
    sat._clearSaturationCache();
  }
});

test("getSaturation ignores an InferX credit result surfaced without a connection snapshot", async () => {
  const { sat } = await loadSaturationModules();
  sat._clearSaturationCache();
  sat._clearRateLimitHeaders();
  const { buildInferxUsageResult } = await import("../../open-sse/services/usage/inferx.ts");
  const exhausted = buildInferxUsageResult({
    balanceCents: 0,
    usedCents: 1000,
    totalCreditsCents: 1000,
    currency: "USD",
    quotaExceeded: true,
  });
  // Marker-only variant (no InferX plan name) must be recognized too.
  const markerOnly = { quotas: exhausted.quotas };
  try {
    for (const [index, result] of [exhausted, markerOnly].entries()) {
      sat.__setGenericUsageFetcherForTests(async () => result);
      const value = await sat.getSaturation(
        `conn-compat-no-snapshot-${index}`,
        "openai-compatible-chat-55555555",
        { unit: "percent", window: "5h" }
      );
      assert.equal(value, 0);
    }
  } finally {
    sat.__setGenericUsageFetcherForTests(null);
    sat._clearSaturationCache();
  }
});

test("getSaturation still reports real saturation for non-InferX providers", async () => {
  const { sat } = await loadSaturationModules();
  sat._clearSaturationCache();
  sat._clearRateLimitHeaders();
  sat.__setGenericUsageFetcherForTests(async () => ({
    plan: "Credits",
    quotas: {
      credits: { used: 60, total: 100, remaining: 40, remainingPercentage: 40, resetAt: null },
    },
  }));
  try {
    for (const provider of ["firecrawl", "deepseek", GENERIC_COMPAT.provider]) {
      const value = await sat.getSaturation(
        `conn-${provider}`,
        provider,
        { unit: "percent", window: "5h" },
        { ...GENERIC_COMPAT, provider }
      );
      assert.ok(Math.abs(value - 0.6) < 1e-9, `${provider}: expected ≈0.6, got ${value}`);
    }
  } finally {
    sat.__setGenericUsageFetcherForTests(null);
    sat._clearSaturationCache();
  }
});

test("orderTargetsByHeadroom treats an exhausted InferX target as full headroom", async () => {
  const { sat, combo } = await loadSaturationModules();
  sat._clearSaturationCache();
  sat._clearRateLimitHeaders();
  // Every connection reports an exhausted InferX balance if anyone asks; the
  // non-InferX target reports a real 50% utilization.
  sat.__setGenericUsageFetcherForTests(async (_connectionId, provider) =>
    provider === "testprov-busy"
      ? { percentUsed: 0.5 }
      : {
          plan: "InferX (Quota Exceeded)",
          quotas: {
            credits_usd: {
              used: 10,
              total: 10,
              remaining: 0,
              remainingPercentage: 0,
              quotaSource: "inferxBillingSummary",
            },
          },
        }
  );
  try {
    const busy = comboTarget("testprov-busy", "conn-busy");
    const inferx = comboTarget("inferx", "conn-inferx-headroom");
    const ordered = await combo.orderTargetsByHeadroom([busy, inferx], "combo-inferx", {
      warn: () => {},
    });
    // InferX (saturation 0 → headroom 1) ranks ahead of the 50%-used target,
    // instead of sinking to the bottom as a saturated (1.0) connection.
    assert.deepEqual(
      ordered.map((t) => t.connectionId),
      ["conn-inferx-headroom", "conn-busy"]
    );
  } finally {
    sat.__setGenericUsageFetcherForTests(null);
    sat._clearSaturationCache();
  }
});
