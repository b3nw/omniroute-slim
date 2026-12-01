import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.API_KEY_SECRET = "codex-search-scope-policy-secret";
const OWNED_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-codex-search-scope-"));
process.env.DATA_DIR = OWNED_DATA_DIR;

const AUTO_FLAG = "CODEX_SEARCH_AUTO_FALLBACK_ENABLED";
const CODEX_URL = "https://chatgpt.com/backend-api/codex/responses";
const OPENAI_URL = "https://api.openai.com/v1/chat/completions";

const core = await import("../../src/lib/db/core.ts");
const apiKeys = await import("../../src/lib/db/apiKeys.ts");
const providers = await import("../../src/lib/db/providers.ts");
const settings = await import("../../src/lib/db/settings.ts");
const poolsDb = await import("../../src/lib/db/quotaPools.ts");
const route = await import("../../src/app/api/v1/search/route.ts");
const { executeWebSearch, WebSearchExecutionError } =
  await import("../../src/lib/search/executeWebSearch.ts");
const { computeCacheKey } = await import("../../open-sse/services/searchCache.ts");
const { handleBuiltinToolExecution } =
  await import("../../open-sse/handlers/chatCore/builtinToolExecution.ts");
const { handleChatCore } = await import("../../open-sse/handlers/chatCore.ts");
const { OMNIROUTE_WEB_SEARCH_FALLBACK_TOOL_NAME } =
  await import("../../open-sse/services/webSearchFallback.ts");
const { closeCallLogSaves } = await import("../../src/lib/usage/callLogs.ts");

const fixture = fs.readFileSync(
  new URL("../fixtures/codex-search/real_en_ref_param.sse", import.meta.url),
  "utf8"
);

const originalFetch = globalThis.fetch;
let seq = 0;

function uniqueQuery(prefix: string): string {
  return `${prefix} ${Date.now()}-${seq++}`;
}

async function seedCodex(accessToken: string, name?: string) {
  return providers.createProviderConnection({
    provider: "codex",
    authType: "oauth",
    name: name ?? `codex-scope-${seq++}`,
    accessToken,
    isActive: true,
    testStatus: "active",
    providerSpecificData: { workspaceId: `ws-${accessToken}`, quotaPreflightEnabled: false },
  });
}

async function seedApiKeyProvider(provider: string, apiKey: string, name?: string) {
  return providers.createProviderConnection({
    provider,
    authType: "apikey",
    name: name ?? `${provider}-${seq++}`,
    apiKey,
    isActive: true,
    testStatus: "active",
    providerSpecificData: { quotaPreflightEnabled: false },
  });
}

async function postSearch(body: Record<string, unknown>, headers: Record<string, string> = {}) {
  return route.POST(
    new Request("http://localhost/api/v1/search", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
    }),
    {}
  );
}

function makeChatToolCallResponse(query: string, provider?: string) {
  return {
    id: `chatcmpl_scope_${seq++}`,
    object: "chat.completion",
    created: 1,
    model: "gpt-4o-mini",
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          tool_calls: [
            {
              index: 0,
              id: `call_ws_${seq++}`,
              type: "function",
              function: {
                name: OMNIROUTE_WEB_SEARCH_FALLBACK_TOOL_NAME,
                arguments: JSON.stringify(provider ? { query, provider } : { query }),
              },
            },
          ],
        },
        finish_reason: "tool_calls",
      },
    ],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  };
}

test.beforeEach(async () => {
  delete process.env[AUTO_FLAG];
  globalThis.fetch = originalFetch;
  for (const conn of await providers.getProviderConnections()) {
    await providers.deleteProviderConnection(String(conn.id));
  }
  await settings.updateSettings({ blockedProviders: [] });
});

test.afterEach(() => {
  delete process.env[AUTO_FLAG];
  globalThis.fetch = originalFetch;
});

test.after(async () => {
  await closeCallLogSaves(500);
  core.resetDbInstance();
  fs.rmSync(OWNED_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

// ---------------------------------------------------------------------------
// P1-1: Cache & in-flight coalescing scope partitioning
// ---------------------------------------------------------------------------

test("P1-1: computeCacheKey partitions by scope, normalizes order/dups, preserves [] vs null and legacy compat", () => {
  const legacyOmitted = computeCacheKey("scope key", "brave-search", "web", 5);
  const legacyUndefined = computeCacheKey(
    "scope key",
    "brave-search",
    "web",
    5,
    undefined,
    undefined,
    undefined,
    undefined
  );
  const legacyNull = computeCacheKey(
    "scope key",
    "brave-search",
    "web",
    5,
    undefined,
    undefined,
    undefined,
    null
  );
  assert.equal(legacyOmitted, legacyUndefined);
  assert.equal(legacyOmitted, legacyNull);

  const scopeNullAc = computeCacheKey(
    "scope key",
    "brave-search",
    "web",
    5,
    undefined,
    undefined,
    undefined,
    { allowedConnections: null }
  );
  const scopeEmptyAc = computeCacheKey(
    "scope key",
    "brave-search",
    "web",
    5,
    undefined,
    undefined,
    undefined,
    { allowedConnections: [] }
  );
  assert.notEqual(scopeNullAc, legacyOmitted);
  assert.notEqual(scopeNullAc, scopeEmptyAc);

  const acAB = computeCacheKey(
    "scope key",
    "brave-search",
    "web",
    5,
    undefined,
    undefined,
    undefined,
    { allowedConnections: ["b", "a", "a"], connectionId: "brave-1" }
  );
  const acBA = computeCacheKey(
    "scope key",
    "brave-search",
    "web",
    5,
    undefined,
    undefined,
    undefined,
    { allowedConnections: ["a", "b"], connectionId: "brave-1" }
  );
  const acOnlyA = computeCacheKey(
    "scope key",
    "brave-search",
    "web",
    5,
    undefined,
    undefined,
    undefined,
    { allowedConnections: ["a"], connectionId: "brave-1" }
  );
  assert.equal(acAB, acBA);
  assert.notEqual(acAB, acOnlyA);

  const cid1 = computeCacheKey(
    "scope key",
    "codex-search",
    "web",
    5,
    undefined,
    undefined,
    undefined,
    { allowedConnections: null, connectionId: "codex-1" }
  );
  const cid2 = computeCacheKey(
    "scope key",
    "codex-search",
    "web",
    5,
    undefined,
    undefined,
    undefined,
    { allowedConnections: null, connectionId: "codex-2" }
  );
  assert.notEqual(cid1, cid2);

  const altCodex = computeCacheKey(
    "scope key",
    "brave-search",
    "web",
    5,
    undefined,
    undefined,
    undefined,
    {
      allowedConnections: ["brave-1"],
      connectionId: "brave-1",
      alternateProvider: "codex-search",
      alternateConnectionId: "codex-1",
    }
  );
  const altDdg = computeCacheKey(
    "scope key",
    "brave-search",
    "web",
    5,
    undefined,
    undefined,
    undefined,
    {
      allowedConnections: ["brave-1"],
      connectionId: "brave-1",
      alternateProvider: "duckduckgo-free",
      alternateConnectionId: null,
    }
  );
  const altCodex2 = computeCacheKey(
    "scope key",
    "brave-search",
    "web",
    5,
    undefined,
    undefined,
    undefined,
    {
      allowedConnections: ["brave-1"],
      connectionId: "brave-1",
      alternateProvider: "codex-search",
      alternateConnectionId: "codex-2",
    }
  );
  assert.notEqual(altCodex, altDdg);
  assert.notEqual(altCodex, altCodex2);
});

test("P1-1: /v1/search warm cache isolates failover Codex result from key restricted away from Codex", async () => {
  process.env[AUTO_FLAG] = "true";
  const braveConn = await seedApiKeyProvider("brave-search", "brave-key-1", "brave-1");
  const codexConn = await seedCodex("codex-token-1", "codex-1");
  await settings.updateSettings({ blockedProviders: ["context7"] });

  const keyA = await apiKeys.createApiKey("key-a-warm", "machine-p1-1a", [], {
    allowedConnections: [String(braveConn.id), String(codexConn.id)],
  });
  const keyB = await apiKeys.createApiKey("key-b-warm", "machine-p1-1b", [], {
    allowedConnections: [String(braveConn.id)],
  });

  const calls: string[] = [];
  globalThis.fetch = async (input) => {
    const url = String(input);
    calls.push(url);
    if (url.includes("api.search.brave.com")) return new Response("brave down", { status: 503 });
    if (url === CODEX_URL) return new Response(fixture);
    if (url.includes("duckduckgo.com")) return new Response("<html></html>");
    throw new Error(`Unexpected fetch: ${url}`);
  };

  const query = uniqueQuery("warm-cache-isolation");
  const resA = await postSearch({ query }, { Authorization: `Bearer ${keyA.key}` });
  assert.equal(resA.status, 200);
  const bodyA = await resA.json();
  assert.equal(bodyA.provider, "codex-search");
  assert.equal(bodyA.cached, false);

  const resB = await postSearch({ query }, { Authorization: `Bearer ${keyB.key}` });
  assert.equal(resB.status, 200);
  const bodyB = await resB.json();
  assert.equal(bodyB.provider, "duckduckgo-free");
  assert.equal(bodyB.cached, false);
  assert.equal(calls.filter((u) => u === CODEX_URL).length, 1);
});

test("P1-1: /v1/search concurrent in-flight coalescing isolates Key B from Key A's Codex failover", async () => {
  process.env[AUTO_FLAG] = "true";
  const braveConn = await seedApiKeyProvider("brave-search", "brave-key-2", "brave-coal");
  const codexConn = await seedCodex("codex-token-coal", "codex-coal");
  await settings.updateSettings({ blockedProviders: ["context7"] });

  const keyA = await apiKeys.createApiKey("key-a-coal", "machine-p1-2a", [], {
    allowedConnections: [String(braveConn.id), String(codexConn.id)],
  });
  const keyB = await apiKeys.createApiKey("key-b-coal", "machine-p1-2b", [], {
    allowedConnections: [String(braveConn.id)],
  });

  let releaseBrave!: () => void;
  const braveGate = new Promise<void>((resolve) => {
    releaseBrave = resolve;
  });
  const braveSafetyTimer = setTimeout(releaseBrave, 150);
  let braveCalls = 0;

  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.includes("api.search.brave.com")) {
      braveCalls++;
      if (braveCalls === 2) releaseBrave();
      await braveGate;
      return new Response("brave unavailable", { status: 503 });
    }
    if (url === CODEX_URL) return new Response(fixture);
    if (url.includes("duckduckgo.com")) return new Response("<html></html>");
    throw new Error(`Unexpected fetch: ${url}`);
  };

  const query = uniqueQuery("inflight-coalesce-isolation");
  const [resA, resB] = await Promise.all([
    postSearch({ query }, { Authorization: `Bearer ${keyA.key}` }),
    postSearch({ query }, { Authorization: `Bearer ${keyB.key}` }),
  ]);
  clearTimeout(braveSafetyTimer);

  assert.equal(resA.status, 200);
  assert.equal(resB.status, 200);
  const bodyA = await resA.json();
  const bodyB = await resB.json();
  assert.equal(bodyA.provider, "codex-search");
  assert.equal(bodyB.provider, "duckduckgo-free");
  assert.equal(bodyB.cached, false);
  assert.equal(braveCalls, 2);
});

test("P1-1: disjoint Codex keys do not share warm cache or in-flight promises; same-scope repeats hit cache", async () => {
  const codex1 = await seedCodex("codex-tok-1", "codex-disjoint-1");
  const codex2 = await seedCodex("codex-tok-2", "codex-disjoint-2");

  const key1 = await apiKeys.createApiKey("codex-key-1", "machine-p1-3a", [], {
    allowedConnections: [String(codex1.id)],
  });
  const key2 = await apiKeys.createApiKey("codex-key-2", "machine-p1-3b", [], {
    allowedConnections: [String(codex2.id)],
  });

  const seenTokens: string[] = [];
  let releasePair!: () => void;
  const pairGate = new Promise<void>((resolve) => {
    releasePair = resolve;
  });
  const pairSafetyTimer = setTimeout(releasePair, 150);
  let inFlightCount = 0;

  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url !== CODEX_URL) throw new Error(`Unexpected fetch: ${url}`);
    const auth = new Headers(init?.headers).get("authorization") || "";
    seenTokens.push(auth);
    if (inFlightCount >= 0) {
      inFlightCount++;
      if (inFlightCount === 2) releasePair();
      if (inFlightCount <= 2) await pairGate;
    }
    return new Response(fixture);
  };

  // Concurrent /v1/search requests for disjoint keys must NOT coalesce
  const routeQuery = uniqueQuery("disjoint-codex-route");
  const [r1, r2] = await Promise.all([
    postSearch(
      { query: routeQuery, provider: "codex-search" },
      { Authorization: `Bearer ${key1.key}` }
    ),
    postSearch(
      { query: routeQuery, provider: "codex-search" },
      { Authorization: `Bearer ${key2.key}` }
    ),
  ]);
  clearTimeout(pairSafetyTimer);
  assert.equal(r1.status, 200);
  assert.equal(r2.status, 200);
  const b1 = await r1.json();
  const b2 = await r2.json();
  assert.equal(b1.cached, false);
  assert.equal(b2.cached, false);
  assert.deepEqual([...seenTokens].sort(), ["Bearer codex-tok-1", "Bearer codex-tok-2"]);

  // Repeat for key1 hits warm cache
  const r1Repeat = await postSearch(
    { query: routeQuery, provider: "codex-search" },
    { Authorization: `Bearer ${key1.key}` }
  );
  assert.equal(r1Repeat.status, 200);
  assert.equal((await r1Repeat.json()).cached, true);

  // Repeat test via executeWebSearch
  seenTokens.length = 0;
  inFlightCount = 0;
  let releaseMirrorPair!: () => void;
  const mirrorGate = new Promise<void>((resolve) => {
    releaseMirrorPair = resolve;
  });
  const mirrorSafetyTimer = setTimeout(releaseMirrorPair, 150);
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url !== CODEX_URL) throw new Error(`Unexpected fetch: ${url}`);
    seenTokens.push(new Headers(init?.headers).get("authorization") || "");
    inFlightCount++;
    if (inFlightCount === 2) releaseMirrorPair();
    if (inFlightCount <= 2) await mirrorGate;
    return new Response(fixture);
  };

  const mirrorQuery = uniqueQuery("disjoint-codex-mirror");
  const [m1, m2] = await Promise.all([
    executeWebSearch({ query: mirrorQuery, provider: "codex-search", apiKeyId: key1.id }),
    executeWebSearch({ query: mirrorQuery, provider: "codex-search", apiKeyId: key2.id }),
  ]);
  clearTimeout(mirrorSafetyTimer);
  assert.equal(m1.cached, false);
  assert.equal(m2.cached, false);
  assert.deepEqual([...seenTokens].sort(), ["Bearer codex-tok-1", "Bearer codex-tok-2"]);

  const m1Repeat = await executeWebSearch({
    query: mirrorQuery,
    provider: "codex-search",
    apiKeyId: key1.id,
  });
  assert.equal(m1Repeat.cached, true);
});

// ---------------------------------------------------------------------------
// P1-2: blockedProviders enforcement in executeWebSearch (& route alias parity)
// ---------------------------------------------------------------------------

for (const blockedEntry of ["codex-search", "codex_search", "codex", "cx"]) {
  for (const requestedProvider of ["codex-search", "codex_search"]) {
    test(`P1-2: executeWebSearch & /v1/search reject explicit ${requestedProvider} with 403 when blockedProviders=[${blockedEntry}]`, async () => {
      await seedCodex("codex-blocked-token");
      await settings.updateSettings({ blockedProviders: [blockedEntry] });
      const calls: string[] = [];
      globalThis.fetch = async (input) => {
        calls.push(String(input));
        return new Response(fixture);
      };

      await assert.rejects(
        () =>
          executeWebSearch({
            query: uniqueQuery("blocked-explicit-mirror"),
            provider: requestedProvider,
          }),
        (err: unknown) => {
          assert.ok(err instanceof WebSearchExecutionError);
          assert.equal(err.statusCode, 403);
          return true;
        }
      );

      const routeRes = await postSearch({
        query: uniqueQuery("blocked-explicit-route"),
        provider: requestedProvider,
      });
      assert.equal(routeRes.status, 403);
      assert.equal(calls.length, 0);
    });
  }
}

test("P1-2: executeWebSearch auto-select skips blocked codex-search/codex/cx and fails when both codex and duckduckgo are blocked", async () => {
  process.env[AUTO_FLAG] = "true";
  await seedCodex("codex-auto-blocked-token");
  const calls: string[] = [];
  globalThis.fetch = async (input) => {
    const url = String(input);
    calls.push(url);
    if (url === CODEX_URL) return new Response(fixture);
    if (url.includes("duckduckgo.com")) return new Response("<html></html>");
    throw new Error(`Unexpected fetch: ${url}`);
  };

  for (const blocked of ["codex-search", "codex", "cx"]) {
    calls.length = 0;
    await settings.updateSettings({ blockedProviders: [blocked] });
    const res = await executeWebSearch({ query: uniqueQuery(`blocked-auto-${blocked}`) });
    assert.equal(res.data.provider, "duckduckgo-free");
    assert.ok(calls.length > 0 && calls.every((u) => u.includes("duckduckgo.com")));
  }

  for (const blockedPair of [
    ["codex-search", "duckduckgo-free"],
    ["cx", "duckduckgo-free"],
  ]) {
    calls.length = 0;
    await settings.updateSettings({ blockedProviders: blockedPair });
    await assert.rejects(
      () => executeWebSearch({ query: uniqueQuery(`blocked-auto-both-${blockedPair[0]}`) }),
      (err: unknown) => {
        assert.ok(err instanceof WebSearchExecutionError);
        assert.equal(err.statusCode, 400);
        return true;
      }
    );
    assert.equal(calls.length, 0);
  }
});

test("P1-2: blocking credential-fallback alias xao skips xai-oauth for x-search across executeWebSearch and /v1/search", async () => {
  await providers.createProviderConnection({
    provider: "xai-oauth",
    authType: "oauth",
    name: `xai-oauth-blocked-${seq++}`,
    accessToken: "blocked-xai-oauth-token",
    isActive: true,
    testStatus: "active",
    providerSpecificData: { quotaPreflightEnabled: false },
  });
  await settings.updateSettings({ blockedProviders: ["xao"] });

  const seenAuths: string[] = [];
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url === "https://api.x.ai/v1/responses") {
      seenAuths.push(new Headers(init?.headers).get("authorization") || "");
      return Response.json({
        output_text: "X search hit",
        citations: ["https://x.com/omniroute/status/1234567890"],
      });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };

  // When only the blocked xai-oauth fallback exists, both paths must fail closed with 0 upstream calls
  await assert.rejects(
    () =>
      executeWebSearch({
        query: uniqueQuery("x-search-blocked-xao-mirror"),
        provider: "x-search",
      }),
    (err: unknown) => {
      assert.ok(err instanceof WebSearchExecutionError);
      assert.equal(err.statusCode, 400);
      return true;
    }
  );
  const blockedRouteRes = await postSearch({
    query: uniqueQuery("x-search-blocked-xao-route"),
    provider: "x-search",
  });
  assert.equal(blockedRouteRes.status, 400);
  assert.equal(seenAuths.length, 0);

  // Adding an unblocked xai API key fallback lets x-search dispatch using only the unblocked credential
  await seedApiKeyProvider("xai", "unblocked-xai-api-key", "xai-unblocked");

  const mirrorRes = await executeWebSearch({
    query: uniqueQuery("x-search-unblocked-xai-mirror"),
    provider: "x-search",
  });
  assert.equal(mirrorRes.data.provider, "x-search");

  const routeRes = await postSearch({
    query: uniqueQuery("x-search-unblocked-xai-route"),
    provider: "x-search",
  });
  assert.equal(routeRes.status, 200);
  assert.equal((await routeRes.json()).provider, "x-search");
  assert.deepEqual(seenAuths, ["Bearer unblocked-xai-api-key", "Bearer unblocked-xai-api-key"]);
});

test("P1-2: blocking brave-search excludes it from executeWebSearch auto-select primary and execution-time alternate failover", async () => {
  await seedApiKeyProvider("brave-search", "brave-blocked-key");
  await seedApiKeyProvider("serper-search", "serper-ok-key");
  await settings.updateSettings({ blockedProviders: ["brave-search"] });

  const calls: string[] = [];
  let serperFails = false;
  globalThis.fetch = async (input) => {
    const url = String(input);
    calls.push(url);
    if (url.includes("google.serper.dev")) {
      return serperFails
        ? new Response("serper down", { status: 503 })
        : Response.json({ organic: [{ title: "Serper ok", link: "https://example.com" }] });
    }
    if (url.includes("api.search.brave.com")) {
      return Response.json({ web: { results: [] } });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };

  // Primary auto-select skips brave-search and picks serper-search
  const primaryRes = await executeWebSearch({ query: uniqueQuery("brave-blocked-primary") });
  assert.equal(primaryRes.data.provider, "serper-search");
  assert.ok(!calls.some((u) => u.includes("api.search.brave.com")));

  // Execution-time failover when serper fails must NOT contact blocked brave-search
  calls.length = 0;
  serperFails = true;
  await assert.rejects(
    () => executeWebSearch({ query: uniqueQuery("brave-blocked-alt") }),
    (err: unknown) => err instanceof WebSearchExecutionError
  );
  assert.ok(calls.some((u) => u.includes("google.serper.dev")));
  assert.ok(!calls.some((u) => u.includes("api.search.brave.com")));
});

// ---------------------------------------------------------------------------
// P1-3: allowedQuotas propagation & [] deny-all across chatCore -> builtinToolExecution -> executeWebSearch
// ---------------------------------------------------------------------------

test("P1-3: explicit allowedConnections: [] fails closed (0 upstream calls) in executeWebSearch and handleBuiltinToolExecution", async () => {
  process.env[AUTO_FLAG] = "true";
  await seedCodex("codex-deny-all-token");
  const calls: string[] = [];
  globalThis.fetch = async (input) => {
    calls.push(String(input));
    return new Response(fixture);
  };

  // Explicit provider mode
  await assert.rejects(
    () =>
      executeWebSearch({
        query: uniqueQuery("deny-all-explicit"),
        provider: "codex-search",
        allowedConnections: [],
      }),
    (err: unknown) => {
      assert.ok(err instanceof WebSearchExecutionError);
      assert.equal(err.statusCode, 403);
      return true;
    }
  );

  // Auto-fallback mode (must not dispatch to Codex OR DuckDuckGo)
  await assert.rejects(
    () =>
      executeWebSearch({
        query: uniqueQuery("deny-all-auto"),
        allowedConnections: [],
      }),
    (err: unknown) => {
      assert.ok(err instanceof WebSearchExecutionError);
      assert.equal(err.statusCode, 403);
      return true;
    }
  );

  // Via handleBuiltinToolExecution
  const builtinOut = await handleBuiltinToolExecution(
    makeChatToolCallResponse(uniqueQuery("deny-all-builtin")),
    "gpt-4o-mini",
    {
      apiKeyId: "local",
      allowedConnections: [],
      builtinToolNames: [OMNIROUTE_WEB_SEARCH_FALLBACK_TOOL_NAME],
      provider: "openai",
      model: "gpt-4o-mini",
    }
  );
  const parsedToolResult = JSON.parse(builtinOut.tool_results[0].output);
  assert.ok(typeof parsedToolResult.error === "string" && parsedToolResult.error.length > 0);
  assert.equal(calls.length, 0);
});

test("P1-3: quota-exclusive key (OpenAI-only pool) never contacts outside Codex across executeWebSearch, handleBuiltinToolExecution, and handleChatCore", async () => {
  process.env[AUTO_FLAG] = "true";
  await seedCodex("codex-outside-token", "codex-outside");
  const openaiConn = await seedApiKeyProvider(
    "openai",
    "synthetic-pool-openai",
    "openai-pool-conn"
  );
  const pool = poolsDb.createPool({
    connectionId: String(openaiConn.id),
    name: "OpenAI Only Pool",
  });

  const quotaKey = await apiKeys.createApiKey("quota-openai-only", "machine-p1-3-q1");
  await apiKeys.updateApiKeyPermissions(quotaKey.id, { allowedQuotas: [pool.id] });
  const persistedKey = await apiKeys.getApiKeyById(quotaKey.id);
  assert.ok(persistedKey);

  const calls: string[] = [];
  globalThis.fetch = async (input) => {
    const url = String(input);
    calls.push(url);
    if (url === OPENAI_URL) {
      return new Response(JSON.stringify(makeChatToolCallResponse(uniqueQuery("chatcore-quota"))), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url.includes("duckduckgo.com")) return new Response("<html></html>");
    if (url === CODEX_URL) return new Response(fixture);
    throw new Error(`Unexpected fetch: ${url}`);
  };

  // 1. Direct executeWebSearch({ apiKeyId })
  const directRes = await executeWebSearch({
    query: uniqueQuery("quota-direct"),
    apiKeyId: quotaKey.id,
  });
  assert.equal(directRes.data.provider, "duckduckgo-free");

  // 2. handleBuiltinToolExecution({ apiKeyId, allowedConnections: null, allowedQuotas: [pool.id] })
  const builtinRes = await handleBuiltinToolExecution(
    makeChatToolCallResponse(uniqueQuery("quota-builtin")),
    "gpt-4o-mini",
    {
      apiKeyId: quotaKey.id,
      allowedConnections: null,
      allowedQuotas: [pool.id],
      builtinToolNames: [OMNIROUTE_WEB_SEARCH_FALLBACK_TOOL_NAME],
      provider: "openai",
      model: "gpt-4o-mini",
    }
  );
  const builtinPayload = JSON.parse(builtinRes.tool_results[0].output);
  assert.equal(builtinPayload.provider, "duckduckgo-free");

  // 3. handleChatCore non-streaming builtin tool execution
  const chatBody = {
    model: "gpt-4o-mini",
    stream: false,
    messages: [{ role: "user", content: "find latest news" }],
    tools: [{ type: "web_search" }],
  };
  const chatRes = await handleChatCore({
    body: structuredClone(chatBody),
    modelInfo: { provider: "openai", model: "gpt-4o-mini", extendedContext: false },
    credentials: { apiKey: "synthetic-pool-openai", providerSpecificData: {} },
    log: { debug() {}, info() {}, warn() {}, error() {} },
    clientRawRequest: {
      endpoint: "/v1/chat/completions",
      body: structuredClone(chatBody),
      headers: new Headers({ accept: "application/json" }),
    },
    apiKeyInfo: persistedKey,
    userAgent: "codex-search-scope-policy-test",
  });
  assert.equal(chatRes.success, true);
  const chatPayload = await chatRes.response.json();
  const chatToolPayload = JSON.parse(chatPayload.tool_results[0].output);
  assert.equal(chatToolPayload.provider, "duckduckgo-free");

  // 4. handleChatCore with partial apiKeyInfo (only { id }, omitting allowedQuotas/allowedConnections)
  // must preserve undefined so executeWebSearch hydrates quota scope from DB
  const partialChatRes = await handleChatCore({
    body: structuredClone(chatBody),
    modelInfo: { provider: "openai", model: "gpt-4o-mini", extendedContext: false },
    credentials: { apiKey: "synthetic-pool-openai", providerSpecificData: {} },
    log: { debug() {}, info() {}, warn() {}, error() {} },
    clientRawRequest: {
      endpoint: "/v1/chat/completions",
      body: structuredClone(chatBody),
      headers: new Headers({ accept: "application/json" }),
    },
    apiKeyInfo: { id: quotaKey.id },
    userAgent: "codex-search-scope-policy-partial-test",
  });
  assert.equal(partialChatRes.success, true);
  const partialChatPayload = await partialChatRes.response.json();
  const partialToolPayload = JSON.parse(partialChatPayload.tool_results[0].output);
  assert.equal(partialToolPayload.provider, "duckduckgo-free");

  assert.ok(
    !calls.includes(CODEX_URL),
    `Outside Codex must never be contacted: ${JSON.stringify(calls)}`
  );
});

test("P1-3: quota-exclusive key with pooled codex-pool-1 selects it over earlier codex-outside-2", async () => {
  process.env[AUTO_FLAG] = "true";
  await seedCodex("codex-outside-2-token", "codex-outside-2");
  const poolCodex = await seedCodex("codex-pool-1-token", "codex-pool-1");
  const pool = poolsDb.createPool({ connectionId: String(poolCodex.id), name: "Codex Pool 1" });

  const quotaKey = await apiKeys.createApiKey("quota-codex-pool", "machine-p1-3-q2");
  await apiKeys.updateApiKeyPermissions(quotaKey.id, { allowedQuotas: [pool.id] });

  const seenAuths: string[] = [];
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url !== CODEX_URL) throw new Error(`Unexpected fetch: ${url}`);
    seenAuths.push(new Headers(init?.headers).get("authorization") || "");
    return new Response(fixture);
  };

  const builtinRes = await handleBuiltinToolExecution(
    makeChatToolCallResponse(uniqueQuery("quota-codex-pool-builtin")),
    "gpt-4o-mini",
    {
      apiKeyId: quotaKey.id,
      allowedConnections: null,
      allowedQuotas: [pool.id],
      builtinToolNames: [OMNIROUTE_WEB_SEARCH_FALLBACK_TOOL_NAME],
      provider: "openai",
      model: "gpt-4o-mini",
    }
  );
  const parsed = JSON.parse(builtinRes.tool_results[0].output);
  assert.equal(parsed.provider, "codex-search");
  assert.deepEqual(seenAuths, ["Bearer codex-pool-1-token"]);
});

test("P1-3: quota-exclusive key with missing pool OR disjoint allowedConnections ∩ allowedQuotas fails closed (0 upstream calls)", async () => {
  process.env[AUTO_FLAG] = "true";
  const codexConn = await seedCodex("codex-disjoint-quota-token", "codex-q");
  const braveConn = await seedApiKeyProvider("brave-search", "brave-q-key", "brave-q");
  const codexPool = poolsDb.createPool({
    connectionId: String(codexConn.id),
    name: "Codex Disjoint Pool",
  });

  const missingPoolKey = await apiKeys.createApiKey("missing-pool-key", "machine-p1-3-q3");
  await apiKeys.updateApiKeyPermissions(missingPoolKey.id, {
    allowedQuotas: ["nonexistent-pool-id"],
  });

  const disjointKey = await apiKeys.createApiKey("disjoint-quota-key", "machine-p1-3-q4", [], {
    allowedConnections: [String(braveConn.id)],
  });
  await apiKeys.updateApiKeyPermissions(disjointKey.id, {
    allowedQuotas: [codexPool.id],
  });

  const calls: string[] = [];
  globalThis.fetch = async (input) => {
    calls.push(String(input));
    return new Response(fixture);
  };

  await assert.rejects(
    () => executeWebSearch({ query: uniqueQuery("missing-pool"), apiKeyId: missingPoolKey.id }),
    (err: unknown) => err instanceof WebSearchExecutionError && err.statusCode === 403
  );

  await assert.rejects(
    () => executeWebSearch({ query: uniqueQuery("disjoint-pool"), apiKeyId: disjointKey.id }),
    (err: unknown) => err instanceof WebSearchExecutionError && err.statusCode === 403
  );

  assert.equal(calls.length, 0);
});

test("P1-3 control: unrestricted DB API key (allowedConnections:[], allowedQuotas:[]) stays unrestricted in executeWebSearch and handleChatCore", async () => {
  process.env[AUTO_FLAG] = "true";
  await seedCodex("codex-unrestricted-token", "codex-unrestricted");
  const unrestrictedKey = await apiKeys.createApiKey("unrestricted-key", "machine-p1-3-ctrl");
  const persistedKey = await apiKeys.getApiKeyById(unrestrictedKey.id);
  assert.ok(persistedKey);
  assert.deepEqual(persistedKey.allowedConnections, []);
  assert.deepEqual(persistedKey.allowedQuotas, []);

  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url === OPENAI_URL) {
      return new Response(
        JSON.stringify(makeChatToolCallResponse(uniqueQuery("unrestricted-chat"))),
        {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }
      );
    }
    if (url === CODEX_URL) return new Response(fixture);
    throw new Error(`Unexpected fetch: ${url}`);
  };

  const directRes = await executeWebSearch({
    query: uniqueQuery("unrestricted-direct"),
    apiKeyId: unrestrictedKey.id,
  });
  assert.equal(directRes.data.provider, "codex-search");

  const chatBody = {
    model: "gpt-4o-mini",
    stream: false,
    messages: [{ role: "user", content: "search anything" }],
    tools: [{ type: "web_search" }],
  };
  const chatRes = await handleChatCore({
    body: structuredClone(chatBody),
    modelInfo: { provider: "openai", model: "gpt-4o-mini", extendedContext: false },
    credentials: { apiKey: "synthetic-unrestricted-openai", providerSpecificData: {} },
    log: { debug() {}, info() {}, warn() {}, error() {} },
    clientRawRequest: {
      endpoint: "/v1/chat/completions",
      body: structuredClone(chatBody),
      headers: new Headers({ accept: "application/json" }),
    },
    apiKeyInfo: persistedKey,
    userAgent: "codex-search-scope-policy-control",
  });
  assert.equal(chatRes.success, true);
  const chatPayload = await chatRes.response.json();
  const chatToolPayload = JSON.parse(chatPayload.tool_results[0].output);
  assert.equal(chatToolPayload.provider, "codex-search");
});
