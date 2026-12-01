import test from "node:test";
import assert from "node:assert/strict";
import fs, { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const OWNED_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-codex-search-routing-"));
process.env.DATA_DIR = OWNED_DATA_DIR;
process.env.API_KEY_SECRET = "codex-search-test-crc-secret";

// Automatic use of the ChatGPT subscription for search is opt-in (default off).
const AUTO_FLAG = "CODEX_SEARCH_AUTO_FALLBACK_ENABLED";

const core = await import("../../src/lib/db/core.ts");
const apiKeys = await import("../../src/lib/db/apiKeys.ts");
const providers = await import("../../src/lib/db/providers.ts");
const settings = await import("../../src/lib/db/settings.ts");
const route = await import("../../src/app/api/v1/search/route.ts");
const { executeWebSearch } = await import("../../src/lib/search/executeWebSearch.ts");

const { getCallLogs, closeCallLogSaves } = await import("../../src/lib/usage/callLogs.ts");
const fixture = readFileSync(
  new URL("../fixtures/codex-search/real_en_ref_param.sse", import.meta.url),
  "utf8"
);
let sequence = 0;

test.beforeEach(async () => {
  delete process.env[AUTO_FLAG];
  for (const connection of await providers.getProviderConnections()) {
    await providers.deleteProviderConnection(connection.id as string);
  }
  await settings.updateSettings({ blockedProviders: [] });
});

test.after(async () => {
  delete process.env[AUTO_FLAG];
  await closeCallLogSaves(500);
  core.resetDbInstance();
  fs.rmSync(OWNED_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

async function seedCodex(
  overrides: Partial<{
    accessToken: string;
    refreshToken: string;
    expiresAt: string;
    name: string;
  }> = {}
) {
  return providers.createProviderConnection({
    provider: "codex",
    authType: "oauth",
    name: overrides.name ?? `codex-search-${sequence++}`,
    accessToken: overrides.accessToken ?? "synthetic-codex-token",
    ...(overrides.refreshToken ? { refreshToken: overrides.refreshToken } : {}),
    ...(overrides.expiresAt ? { expiresAt: overrides.expiresAt } : {}),
    isActive: true,
    testStatus: "active",
    providerSpecificData: { workspaceId: "synthetic-workspace", quotaPreflightEnabled: false },
  });
}

async function request(body: Record<string, unknown> = {}, headers: Record<string, string> = {}) {
  return route.POST(
    new Request("http://localhost/api/v1/search", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify({ query: `codex routing test ${sequence++}`, ...body }),
    })
  );
}

async function stub<T>(
  run: (calls: string[]) => Promise<T>,
  options: { braveFails?: boolean } = {}
) {
  const original = globalThis.fetch;
  const calls: string[] = [];
  globalThis.fetch = async (input) => {
    const url = String(input);
    calls.push(url);
    if (url === "https://chatgpt.com/backend-api/codex/responses") return new Response(fixture);
    if (url.includes("duckduckgo.com")) return new Response("<html></html>");
    if (url.includes("api.search.brave.com")) {
      if (options.braveFails) return new Response("upstream down", { status: 500 });
      return Response.json({ web: { results: [] } });
    }
    throw new Error(`Unexpected mocked fetch: ${url}`);
  };
  try {
    return await run(calls);
  } finally {
    globalThis.fetch = original;
  }
}

test("without Codex credentials last-resort search still uses DuckDuckGo", async () => {
  await stub(async (calls) => {
    const response = await request();
    assert.equal(response.status, 200);
    assert.equal((await response.json()).provider, "duckduckgo-free");
    assert.ok(calls.length > 0 && calls.every((url) => url.includes("duckduckgo.com")));
  });
});

test("flag off (default): a usable Codex connection is never auto-selected, DuckDuckGo answers", async () => {
  await seedCodex();
  await stub(async (calls) => {
    const response = await request();
    assert.equal(response.status, 200);
    assert.equal((await response.json()).provider, "duckduckgo-free");
    assert.ok(calls.length > 0 && calls.every((url) => url.includes("duckduckgo.com")));
  });
});

test("flag off (default): chat/MCP execution mirror never auto-selects Codex", async () => {
  await seedCodex();
  await stub(async (calls) => {
    const result = await executeWebSearch({ query: `mirror codex flag off ${sequence++}` });
    assert.equal(result.data.provider, "duckduckgo-free");
    assert.ok(!calls.includes("https://chatgpt.com/backend-api/codex/responses"));
  });
});

test("flag off (default): a failing paid provider fails over to DuckDuckGo, not Codex", async () => {
  await seedCodex();
  await providers.createProviderConnection({
    provider: "brave-search",
    authType: "apikey",
    name: "codex-alternate-off",
    apiKey: "synthetic-brave",
    isActive: true,
    testStatus: "active",
  });
  // Context7's anonymous tier precedes DuckDuckGo in the base alternate order; take it
  // out so the keyless alternate is DuckDuckGo, as in the isolation suite.
  await settings.updateSettings({ blockedProviders: ["context7"] });
  await stub(
    async (calls) => {
      const response = await request();
      assert.equal(response.status, 200);
      assert.equal((await response.json()).provider, "duckduckgo-free");
      assert.ok(calls.some((url) => url.includes("api.search.brave.com")));
      assert.ok(!calls.includes("https://chatgpt.com/backend-api/codex/responses"));
    },
    { braveFails: true }
  );
});

test("flag on: a failing paid provider fails over to Codex before DuckDuckGo", async () => {
  process.env[AUTO_FLAG] = "true";
  await seedCodex();
  await providers.createProviderConnection({
    provider: "brave-search",
    authType: "apikey",
    name: "codex-alternate-on",
    apiKey: "synthetic-brave",
    isActive: true,
    testStatus: "active",
  });
  await stub(
    async (calls) => {
      const response = await request();
      assert.equal(response.status, 200);
      assert.equal((await response.json()).provider, "codex-search");
      assert.ok(calls.includes("https://chatgpt.com/backend-api/codex/responses"));
      assert.ok(!calls.some((url) => url.includes("duckduckgo.com")));
    },
    { braveFails: true }
  );
});

test("flag on: a usable Codex OAuth connection is the last resort ahead of DuckDuckGo", async () => {
  process.env[AUTO_FLAG] = "true";
  const connection = await seedCodex();
  await stub(async (calls) => {
    const response = await request();
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.provider, "codex-search");
    assert.equal(body.results[0].title, "NousResearch/hermes-agent releases");
    assert.deepEqual(calls, ["https://chatgpt.com/backend-api/codex/responses"]);
    const logs = await getCallLogs({ provider: "codex-search" });
    const log = logs.find((row) => row.connectionId === connection.id);
    assert.ok(log, "call log attributes search to the Codex connection");
    assert.equal(log.tokens.in, 8807);
    assert.equal(log.tokens.out, 92);
  });
});

test("explicit codex_search alias works with the auto-fallback flag off", async () => {
  await seedCodex();
  await stub(async (calls) => {
    const response = await request({ provider: "codex_search", search_type: "news" });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).provider, "codex-search");
    assert.equal(calls.length, 1);
  });
});

test("flag on: chat/MCP execution mirror prefers Codex to DuckDuckGo with no paid credentials", async () => {
  process.env[AUTO_FLAG] = "true";
  await seedCodex();
  await stub(async (calls) => {
    const result = await executeWebSearch({ query: `mirror codex routing ${sequence++}` });
    assert.equal(result.data.provider, "codex-search");
    assert.deepEqual(calls, ["https://chatgpt.com/backend-api/codex/responses"]);
  });
});

test("flag on: blocked codex-search is still not auto-selected", async () => {
  process.env[AUTO_FLAG] = "true";
  await seedCodex();
  await settings.updateSettings({ blockedProviders: ["codex-search"] });
  try {
    await stub(async (calls) => {
      const response = await request();
      assert.equal(response.status, 200);
      assert.equal((await response.json()).provider, "duckduckgo-free");
      assert.ok(calls.every((url) => url.includes("duckduckgo.com")));
    });
  } finally {
    await settings.updateSettings({ blockedProviders: [] });
  }
});

test("flag on: configured paid search remains primary even with Codex available", async () => {
  process.env[AUTO_FLAG] = "true";
  await seedCodex();
  const connection = await providers.createProviderConnection({
    provider: "brave-search",
    authType: "apikey",
    name: "codex-paid-control",
    apiKey: "synthetic-brave",
    isActive: true,
    testStatus: "active",
  });
  try {
    await stub(async (calls) => {
      const response = await request();
      assert.equal(response.status, 200);
      assert.equal((await response.json()).provider, "brave-search");
      assert.ok(calls.every((url) => url.includes("api.search.brave.com")));
    });
  } finally {
    await providers.deleteProviderConnection(connection.id as string);
  }
});

// Slim has no operator search-timeout setting, so Codex always runs on its own 60 s budget
// (not the 15 s global search budget).
test("route Codex timeout uses the 60000ms Codex budget", async (t) => {
  await seedCodex();
  const delays: number[] = [];
  const original = globalThis.setTimeout;
  t.mock.method(
    globalThis,
    "setTimeout",
    (callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
      delays.push(Number(delay));
      return original(callback, delay, ...args);
    }
  );
  await stub(async () => {
    const response = await request({ provider: "codex-search" });
    assert.equal(response.status, 200);
  });
  assert.ok(
    delays.some((delay) => delay > 59_000 && delay <= 60_000),
    JSON.stringify(delays)
  );
  t.mock.restoreAll();
});

test("API key allowedConnections blocks disallowed Codex account in explicit and auto-fallback modes", async () => {
  const connB = await seedCodex({ accessToken: "codex-token-B", name: "codex-B" });
  const unrelated = await providers.createProviderConnection({
    provider: "openai",
    authType: "apikey",
    name: "unrelated-conn-A",
    apiKey: "synthetic-openai",
    isActive: true,
    testStatus: "active",
  });
  const restrictedKey = await apiKeys.createApiKey("restricted-no-codex", "machine-codex-1", [], {
    allowedConnections: [String(unrelated.id)],
  });

  // Explicit codex-search with flag off must reject when only connB exists
  await stub(async (calls) => {
    const response = await request(
      { provider: "codex-search" },
      { Authorization: `Bearer ${restrictedKey.key}` }
    );
    assert.equal(response.status, 400);
    assert.equal(
      calls.length,
      0,
      "must not call upstream Codex when key is restricted away from connB"
    );
  });

  // Auto-fallback with flag on must skip disallowed connB and fall back to DuckDuckGo
  process.env[AUTO_FLAG] = "true";
  await stub(async (calls) => {
    const response = await request({}, { Authorization: `Bearer ${restrictedKey.key}` });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).provider, "duckduckgo-free");
    assert.ok(!calls.includes("https://chatgpt.com/backend-api/codex/responses"));
    assert.ok(calls.some((url) => url.includes("duckduckgo.com")));
  });

  // executeWebSearch mirror must also enforce allowedConnections (explicit and via apiKeyId)
  await assert.rejects(
    () =>
      executeWebSearch({
        query: `restricted explicit mirror ${sequence++}`,
        provider: "codex-search",
        apiKeyId: restrictedKey.id,
      }),
    /No credentials configured for search provider: codex-search/
  );
  await stub(async (calls) => {
    const result = await executeWebSearch({
      query: `restricted fallback mirror ${sequence++}`,
      allowedConnections: [String(unrelated.id)],
    });
    assert.equal(result.data.provider, "duckduckgo-free");
    assert.ok(!calls.includes("https://chatgpt.com/backend-api/codex/responses"));
  });

  assert.ok(connB.id);
});

test("API key allowedConnections pins selection to conn-A even when conn-B precedes it in fill-first", async () => {
  const connB = await seedCodex({ accessToken: "codex-token-B", name: "codex-first-B" });
  const connA = await seedCodex({ accessToken: "codex-token-A", name: "codex-allowed-A" });
  const pinnedKey = await apiKeys.createApiKey("pinned-to-codex-A", "machine-codex-2", [], {
    allowedConnections: [String(connA.id)],
  });

  const authHeaders: string[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url === "https://chatgpt.com/backend-api/codex/responses") {
      authHeaders.push(new Headers(init?.headers).get("authorization") || "");
      return new Response(fixture);
    }
    throw new Error(`Unexpected mocked fetch: ${url}`);
  };
  try {
    // Explicit mode
    const explicitRes = await request(
      { provider: "codex-search" },
      { Authorization: `Bearer ${pinnedKey.key}` }
    );
    assert.equal(explicitRes.status, 200);
    assert.equal((await explicitRes.json()).provider, "codex-search");

    // Auto-fallback mode
    process.env[AUTO_FLAG] = "true";
    const autoRes = await request({}, { Authorization: `Bearer ${pinnedKey.key}` });
    assert.equal(autoRes.status, 200);
    assert.equal((await autoRes.json()).provider, "codex-search");

    // executeWebSearch mirror mode
    const mirrorRes = await executeWebSearch({
      query: `pinned mirror ${sequence++}`,
      provider: "codex-search",
      apiKeyId: pinnedKey.id,
    });
    assert.equal(mirrorRes.data.provider, "codex-search");

    assert.deepEqual(authHeaders, [
      "Bearer codex-token-A",
      "Bearer codex-token-A",
      "Bearer codex-token-A",
    ]);
    assert.notEqual(connA.id, connB.id);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("API key allowedConnections blocks disallowed Codex account during execution-time failover", async () => {
  process.env[AUTO_FLAG] = "true";
  await seedCodex({ accessToken: "codex-disallowed-B", name: "codex-failover-B" });
  const braveConn = await providers.createProviderConnection({
    provider: "brave-search",
    authType: "apikey",
    name: "brave-allowed-only",
    apiKey: "synthetic-brave",
    isActive: true,
    testStatus: "active",
  });
  await settings.updateSettings({ blockedProviders: ["context7"] });
  const braveOnlyKey = await apiKeys.createApiKey("brave-only-key", "machine-codex-3", [], {
    allowedConnections: [String(braveConn.id)],
  });

  await stub(
    async (calls) => {
      const response = await request({}, { Authorization: `Bearer ${braveOnlyKey.key}` });
      assert.equal(response.status, 200);
      assert.equal((await response.json()).provider, "duckduckgo-free");
      assert.ok(calls.some((url) => url.includes("api.search.brave.com")));
      assert.ok(!calls.includes("https://chatgpt.com/backend-api/codex/responses"));
    },
    { braveFails: true }
  );
});

test("route and executeWebSearch refresh an expired Codex OAuth token before upstream dispatch", async () => {
  const conn = await seedCodex({
    accessToken: "expired-route-token",
    refreshToken: "route-refresh-token-1",
    expiresAt: new Date(Date.now() - 60_000).toISOString(),
  });
  const authHeaders: string[] = [];
  let refreshCount = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url === "https://auth.openai.com/oauth/token") {
      refreshCount++;
      return Response.json({
        access_token: "fresh-route-token",
        refresh_token: "route-refresh-token-2",
        expires_in: 3600,
      });
    }
    if (url === "https://chatgpt.com/backend-api/codex/responses") {
      authHeaders.push(new Headers(init?.headers).get("authorization") || "");
      return new Response(fixture);
    }
    throw new Error(`Unexpected mocked fetch: ${url}`);
  };
  try {
    const routeRes = await request({ provider: "codex-search" });
    assert.equal(routeRes.status, 200);
    const mirrorRes = await executeWebSearch({
      query: `refreshed mirror ${sequence++}`,
      provider: "codex-search",
    });
    assert.equal(mirrorRes.data.provider, "codex-search");
    assert.equal(
      refreshCount,
      1,
      "DB persistence lets the second search reuse the refreshed token"
    );
    assert.deepEqual(authHeaders, ["Bearer fresh-route-token", "Bearer fresh-route-token"]);
    const persisted = await providers.getProviderConnectionById(String(conn.id));
    assert.equal(persisted?.accessToken, "fresh-route-token");
    assert.equal(persisted?.refreshToken, "route-refresh-token-2");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("executeWebSearch cache key distinguishes provider_options (model and reasoning_effort)", async () => {
  await seedCodex({ accessToken: "codex-cache-options-token" });
  const dispatchedBodies: Array<{ model: string; effort: string }> = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url === "https://chatgpt.com/backend-api/codex/responses") {
      const parsed = JSON.parse(String(init?.body));
      dispatchedBodies.push({ model: parsed.model, effort: parsed.reasoning?.effort });
      return new Response(fixture);
    }
    throw new Error(`Unexpected mocked fetch: ${url}`);
  };
  try {
    const sharedQuery = `codex provider_options cache test ${sequence++}`;
    const lowRes = await executeWebSearch({
      query: sharedQuery,
      provider: "codex-search",
      provider_options: { model: "gpt-6-luna", reasoning_effort: "low" },
    });
    const highRes = await executeWebSearch({
      query: sharedQuery,
      provider: "codex-search",
      provider_options: { model: "gpt-6-luna", reasoning_effort: "high" },
    });
    const otherModelRes = await executeWebSearch({
      query: sharedQuery,
      provider: "codex-search",
      provider_options: { model: "gpt-5.4-mini", reasoning_effort: "low" },
    });
    const cachedRepeat = await executeWebSearch({
      query: sharedQuery,
      provider: "codex-search",
      provider_options: { model: "gpt-6-luna", reasoning_effort: "low" },
    });

    assert.equal(lowRes.cached, false);
    assert.equal(highRes.cached, false);
    assert.equal(otherModelRes.cached, false);
    assert.equal(cachedRepeat.cached, true);
    assert.deepEqual(dispatchedBodies, [
      { model: "gpt-6-luna", effort: "low" },
      { model: "gpt-6-luna", effort: "high" },
      { model: "gpt-5.4-mini", effort: "low" },
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
