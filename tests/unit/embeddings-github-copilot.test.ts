/**
 * GitHub Copilot embeddings: `github/text-embedding-3-small` (and `-ada-002`)
 * are served by `https://api.githubcopilot.com/embeddings`. Copilot rejects the
 * raw GitHub OAuth token there, so the request must carry the exchanged
 * `copilotToken` plus the Copilot identity headers the chat executor sends, and
 * a bare string `input` must be wrapped into a one-element array (Copilot
 * answers 400 on a string input).
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-embed-github-copilot-"));
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.API_KEY_SECRET = process.env.API_KEY_SECRET || "embed-github-copilot-test-secret";

const core = await import("../../src/lib/db/core.ts");
const providersDb = await import("../../src/lib/db/providers.ts");
const apiKeysDb = await import("../../src/lib/db/apiKeys.ts");
const settingsDb = await import("../../src/lib/db/settings.ts");
const providerEmbeddingsRoute =
  await import("../../src/app/api/v1/providers/[provider]/embeddings/route.ts");
const { resolveProxyForRequest } = await import("../../open-sse/utils/proxyFetch.ts");
const tokenRefresh = await import("../../src/sse/services/tokenRefresh.ts");
const { GithubExecutor } = await import("../../open-sse/executors/github.ts");
const { refreshGithubCopilotSubTokenIfNeeded } =
  await import("../../src/lib/tokenHealthCheckCopilot.ts");
const { ensureCopilotEmbeddingToken, hasUsableCopilotToken } =
  await import("../../src/lib/embeddings/copilotToken.ts");
const { getEmbeddingProvider, parseEmbeddingModel, getAllEmbeddingModels } =
  await import("../../open-sse/config/embeddingRegistry.ts");
const { handleEmbedding } = await import("../../open-sse/handlers/embeddings.ts");
const { createEmbeddingResponse } = await import("../../src/lib/embeddings/service.ts");
const { getGitHubCopilotChatHeaders } =
  await import("../../open-sse/config/providerHeaderProfiles.ts");

const COPILOT_EMBEDDINGS_URL = "https://api.githubcopilot.com/embeddings";
const COPILOT_TOKEN_URL = "https://api.github.com/copilot_internal/v2/token";

test.after(() => {
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

interface CapturedCall {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

function embeddingOk(): Response {
  return new Response(
    JSON.stringify({
      object: "list",
      data: [{ object: "embedding", embedding: [0.1, 0.2], index: 0 }],
      model: "text-embedding-3-small",
      usage: { prompt_tokens: 2, total_tokens: 2 },
    }),
    { status: 200, headers: { "content-type": "application/json" } }
  );
}

/** Mock fetch: Copilot token exchange answers `mintedToken`, everything else is captured. */
function installFetch(calls: CapturedCall[], tokenCalls: string[], mintedToken = "tid=minted") {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (url: unknown, init: RequestInit = {}) => {
    const href = String(url);
    if (href === COPILOT_TOKEN_URL) {
      tokenCalls.push(href);
      return new Response(
        JSON.stringify({ token: mintedToken, expires_at: Math.floor(Date.now() / 1000) + 1800 }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    calls.push({
      url: href,
      headers: { ...((init.headers as Record<string, string>) || {}) },
      body: JSON.parse(String(init.body || "{}")),
    });
    return embeddingOk();
  }) as typeof fetch;
  return () => {
    globalThis.fetch = originalFetch;
  };
}

/** Each service-level test owns exactly one active github connection. */
async function deactivate(id: string): Promise<void> {
  await providersDb.updateProviderConnection(id, { isActive: false });
}

test("registry exposes github embeddings on the Copilot API (3-small + ada-002, no 3-large)", () => {
  const provider = getEmbeddingProvider("github");
  assert.ok(provider, "github must be a curated embedding provider");
  assert.equal(provider.baseUrl, COPILOT_EMBEDDINGS_URL);
  assert.equal(provider.tokenField, "copilotToken");
  assert.deepEqual(
    provider.models.map((m) => [m.id, m.dimensions]),
    [
      ["text-embedding-3-small", 1536],
      ["text-embedding-ada-002", 1536],
    ]
  );
  assert.equal(
    provider.models.some((m) => m.id === "text-embedding-3-large"),
    false,
    "Copilot answers 400 model_not_supported for text-embedding-3-large"
  );
  assert.equal(getEmbeddingProvider("gh"), provider, "the gh alias resolves to github");
  assert.deepEqual(parseEmbeddingModel("gh/text-embedding-3-small"), {
    provider: "github",
    model: "text-embedding-3-small",
  });
  // A bare model id keeps resolving to OpenAI, not to the Copilot entry.
  assert.deepEqual(parseEmbeddingModel("text-embedding-3-small"), {
    provider: "openai",
    model: "text-embedding-3-small",
  });
  const listed = getAllEmbeddingModels().filter((m) => m.provider === "github");
  assert.deepEqual(
    listed.map((m) => m.id),
    ["github/text-embedding-3-small", "github/text-embedding-ada-002"]
  );
});

test("handleEmbedding sends the copilotToken, Copilot identity headers and an array input", async () => {
  const calls: CapturedCall[] = [];
  const restore = installFetch(calls, []);
  try {
    const result = await handleEmbedding({
      body: { model: "github/text-embedding-3-small", input: "hello world" },
      credentials: {
        accessToken: "gho_raw_oauth",
        providerSpecificData: { copilotToken: "tid=abc" },
      },
      log: null,
    });
    assert.equal(result.success, true);
    assert.equal(calls.length, 1);
    const [call] = calls;
    assert.equal(call.url, COPILOT_EMBEDDINGS_URL);
    assert.equal(call.headers.Authorization, "Bearer tid=abc");
    assert.doesNotMatch(JSON.stringify(call.headers), /gho_raw_oauth/);
    const identity = getGitHubCopilotChatHeaders("application/json");
    assert.equal(call.headers["copilot-integration-id"], identity["copilot-integration-id"]);
    assert.equal(call.headers["editor-version"], identity["editor-version"]);
    assert.equal(call.headers["x-github-api-version"], identity["x-github-api-version"]);
    assert.equal(call.headers["Content-Type"], "application/json");
    assert.deepEqual(call.body.input, ["hello world"]);
    assert.equal(call.body.model, "text-embedding-3-small");
  } finally {
    restore();
  }
});

test("handleEmbedding prefers a top-level copilotToken and keeps array input unchanged", async () => {
  const calls: CapturedCall[] = [];
  const restore = installFetch(calls, []);
  try {
    const result = await handleEmbedding({
      body: {
        model: "github/text-embedding-ada-002",
        input: ["a", "b"],
        encoding_format: "float",
      },
      credentials: {
        accessToken: "gho_raw_oauth",
        copilotToken: "tid=top",
        providerSpecificData: { copilotToken: "tid=nested" },
      },
      log: null,
    });
    assert.equal(result.success, true);
    assert.equal(calls[0].headers.Authorization, "Bearer tid=top");
    assert.deepEqual(calls[0].body.input, ["a", "b"]);
    assert.equal(calls[0].body.encoding_format, "float");
  } finally {
    restore();
  }
});

test("other providers keep a bare string input and no Copilot headers", async () => {
  const calls: CapturedCall[] = [];
  const restore = installFetch(calls, []);
  try {
    const result = await handleEmbedding({
      body: { model: "openai/text-embedding-3-small", input: "hello" },
      credentials: { apiKey: "sk-openai", providerSpecificData: { copilotToken: "tid=x" } },
      log: null,
    });
    assert.equal(result.success, true);
    assert.equal(calls[0].body.input, "hello");
    assert.equal(calls[0].headers.Authorization, "Bearer sk-openai");
    assert.equal(calls[0].headers["copilot-integration-id"], undefined);
  } finally {
    restore();
  }
});

test("createEmbeddingResponse uses the stored copilotToken without a token exchange", async () => {
  const conn = (await providersDb.createProviderConnection({
    provider: "github",
    authType: "oauth",
    name: "copilot fresh",
    accessToken: "gho_fresh_oauth",
    isActive: true,
    providerSpecificData: {
      copilotToken: "tid=fresh",
      copilotTokenExpiresAt: Math.floor(Date.now() / 1000) + 3600,
    },
  })) as { id: string };
  const calls: CapturedCall[] = [];
  const tokenCalls: string[] = [];
  const restore = installFetch(calls, tokenCalls);
  try {
    const res = await createEmbeddingResponse({
      model: "github/text-embedding-3-small",
      input: "ping",
    });
    assert.equal(res.status, 200);
    assert.equal(tokenCalls.length, 0);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, COPILOT_EMBEDDINGS_URL);
    assert.equal(calls[0].headers.Authorization, "Bearer tid=fresh");
  } finally {
    restore();
    await deactivate(conn.id);
  }
});

test("createEmbeddingResponse refreshes an expired copilotToken before dispatch and persists it", async () => {
  const conn = (await providersDb.createProviderConnection({
    provider: "github",
    authType: "oauth",
    name: "copilot expired",
    accessToken: "gho_expired_oauth",
    isActive: true,
    providerSpecificData: {
      copilotToken: "tid=stale",
      copilotTokenExpiresAt: Math.floor(Date.now() / 1000) - 60,
    },
  })) as { id: string };
  const calls: CapturedCall[] = [];
  const tokenCalls: string[] = [];
  const restore = installFetch(calls, tokenCalls, "tid=refreshed");
  try {
    const res = await createEmbeddingResponse({
      model: "github/text-embedding-3-small",
      input: "ping",
    });
    assert.equal(res.status, 200);
    assert.equal(tokenCalls.length, 1, "exactly one Copilot token exchange");
    assert.equal(calls[0].headers.Authorization, "Bearer tid=refreshed");
    const stored = (await providersDb.getProviderConnectionById(conn.id)) as {
      providerSpecificData?: { copilotToken?: string };
    };
    assert.equal(stored.providerSpecificData?.copilotToken, "tid=refreshed");
  } finally {
    restore();
    await deactivate(conn.id);
  }
});

test("createEmbeddingResponse mints a copilotToken when the connection has none yet", async () => {
  const conn = (await providersDb.createProviderConnection({
    provider: "github",
    authType: "oauth",
    name: "copilot never chatted",
    accessToken: "gho_new_oauth",
    isActive: true,
  })) as { id: string };
  const calls: CapturedCall[] = [];
  const tokenCalls: string[] = [];
  const restore = installFetch(calls, tokenCalls, "tid=minted");
  try {
    const res = await createEmbeddingResponse({
      model: "github/text-embedding-3-small",
      input: "ping",
    });
    assert.equal(res.status, 200);
    assert.equal(tokenCalls.length, 1);
    assert.equal(calls[0].headers.Authorization, "Bearer tid=minted");
    assert.doesNotMatch(JSON.stringify(calls[0].headers), /gho_new_oauth/);
    const stored = (await providersDb.getProviderConnectionById(conn.id)) as {
      providerSpecificData?: { copilotToken?: string; copilotTokenExpiresAt?: number };
    };
    assert.equal(stored.providerSpecificData?.copilotToken, "tid=minted");
    assert.equal(typeof stored.providerSpecificData?.copilotTokenExpiresAt, "number");
  } finally {
    restore();
    await deactivate(conn.id);
  }
});

test("ensureCopilotEmbeddingToken leaves non-Copilot providers and failed exchanges alone", async () => {
  const called: string[] = [];
  const deps = {
    checkAndRefreshToken: async (_provider: string, creds: Record<string, unknown>) => {
      called.push("check");
      return creds;
    },
    refreshCopilotToken: async () => {
      called.push("mint");
      return null;
    },
    updateProviderCredentials: async () => {
      called.push("persist");
      return true;
    },
  };

  const openaiCreds = { apiKey: "sk-openai" };
  const passthrough = await ensureCopilotEmbeddingToken(
    getEmbeddingProvider("openai"),
    "openai",
    openaiCreds,
    deps
  );
  assert.equal(passthrough, openaiCreds);
  assert.deepEqual(called, []);

  // The exchange answers nothing: keep the credentials, persist nothing.
  const githubCreds = { accessToken: "gho_raw", connectionId: "conn-1" };
  const unchanged = await ensureCopilotEmbeddingToken(
    getEmbeddingProvider("github"),
    "github",
    githubCreds,
    deps
  );
  assert.deepEqual(unchanged, githubCreds);
  assert.deepEqual(called, ["check", "mint"]);

  // A throwing refresh never breaks the request path.
  const throwing = await ensureCopilotEmbeddingToken(
    getEmbeddingProvider("github"),
    "github",
    githubCreds,
    {
      ...deps,
      checkAndRefreshToken: async () => {
        throw new Error("network down");
      },
    }
  );
  assert.deepEqual(throwing, githubCreds);
});

async function withHttpServer(
  handler: http.RequestListener,
  fn: (baseUrl: string) => Promise<void>
): Promise<void> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  try {
    await fn(`http://127.0.0.1:${(address as { port: number }).port}`);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  }
}

function makeScopedEmbeddingRequest(
  provider: string,
  body: Record<string, unknown>,
  apiKey?: string
): Request {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;
  return new Request(`http://localhost/api/v1/providers/${provider}/embeddings`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

test("scoped provider embeddings route enforces API key allowedConnections and handles allExpired", async () => {
  const futureSeconds = Math.floor(Date.now() / 1000) + 3600;
  const connOutOfScope = (await providersDb.createProviderConnection({
    provider: "github",
    authType: "oauth",
    name: "copilot out-of-scope",
    accessToken: "gho_out_of_scope",
    isActive: true,
    priority: 1,
    providerSpecificData: {
      copilotToken: "tid=out-of-scope",
      copilotTokenExpiresAt: futureSeconds,
    },
  })) as { id: string };
  const connAllowed = (await providersDb.createProviderConnection({
    provider: "github",
    authType: "oauth",
    name: "copilot allowed",
    accessToken: "gho_allowed",
    isActive: true,
    priority: 2,
    providerSpecificData: {
      copilotToken: "tid=allowed",
      copilotTokenExpiresAt: futureSeconds,
    },
  })) as { id: string };

  const scopedKey = await apiKeysDb.createApiKey("scoped-copilot-embed", "machine-embed-test", [], {
    allowedConnections: [connAllowed.id],
  });
  const unmatchedKey = await apiKeysDb.createApiKey(
    "unmatched-copilot-embed",
    "machine-embed-test",
    [],
    {
      allowedConnections: ["conn-other-account-not-present"],
    }
  );

  const calls: CapturedCall[] = [];
  const tokenCalls: string[] = [];
  const restore = installFetch(calls, tokenCalls);
  try {
    // Allowed key selects only its permitted connection (even though out-of-scope has higher priority).
    for (const providerSegment of ["github", "gh"]) {
      calls.length = 0;
      const res = await providerEmbeddingsRoute.POST(
        makeScopedEmbeddingRequest(
          providerSegment,
          { model: `${providerSegment}/text-embedding-3-small`, input: "scoped ok" },
          scopedKey.key
        ),
        { params: Promise.resolve({ provider: providerSegment }) }
      );
      assert.equal(res.status, 200, `expected 200 on /v1/providers/${providerSegment}/embeddings`);
      assert.equal(calls.length, 1);
      assert.equal(calls[0].headers.Authorization, "Bearer tid=allowed");
    }

    // Key whose allowlist matches no github connection fails closed without touching out-of-scope accounts.
    for (const providerSegment of ["github", "gh"]) {
      calls.length = 0;
      const res = await providerEmbeddingsRoute.POST(
        makeScopedEmbeddingRequest(
          providerSegment,
          { model: "text-embedding-3-small", input: "blocked" },
          unmatchedKey.key
        ),
        { params: Promise.resolve({ provider: providerSegment }) }
      );
      assert.equal(
        res.status,
        400,
        `expected 400 fail-closed on /v1/providers/${providerSegment}/embeddings`
      );
      assert.equal(calls.length, 0, "must not hit upstream with out-of-scope credentials");
      assert.equal(tokenCalls.length, 0, "must not refresh out-of-scope credentials");
    }

    // When all permitted connections are expired, return 401 instead of dispatching upstream.
    await providersDb.updateProviderConnection(connAllowed.id, { testStatus: "expired" });
    calls.length = 0;
    const expiredRes = await providerEmbeddingsRoute.POST(
      makeScopedEmbeddingRequest(
        "github",
        { model: "github/text-embedding-3-small", input: "expired" },
        scopedKey.key
      ),
      { params: Promise.resolve({ provider: "github" }) }
    );
    assert.equal(expiredRes.status, 401);
    assert.equal(calls.length, 0);
  } finally {
    restore();
    await deactivate(connOutOfScope.id);
    await deactivate(connAllowed.id);
    await apiKeysDb.deleteApiKey(scopedKey.id);
    await apiKeysDb.deleteApiKey(unmatchedKey.id);
  }
});

test("scoped provider embeddings route honors the selected connection's pinned proxy", async () => {
  await withHttpServer(
    (_req, res) => {
      res.writeHead(200);
      res.end("ok");
    },
    async (proxyBaseUrl) => {
      const proxyUrl = new URL(proxyBaseUrl);
      const conn = (await providersDb.createProviderConnection({
        provider: "github",
        authType: "oauth",
        name: "copilot pinned proxy",
        accessToken: "gho_proxy_oauth",
        isActive: true,
        providerSpecificData: {
          copilotToken: "tid=proxied",
          copilotTokenExpiresAt: Math.floor(Date.now() / 1000) + 3600,
        },
      })) as { id: string };

      await settingsDb.setProxyForLevel("key", conn.id, {
        type: "http",
        host: proxyUrl.hostname,
        port: Number(proxyUrl.port),
      });

      let observedSource: string | null = null;
      let observedProxyUrl: string | null = null;
      const originalFetch = globalThis.fetch;
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const href = typeof input === "string" ? input : (input as URL).toString();
        const resolved = resolveProxyForRequest(href);
        observedSource = resolved.source;
        observedProxyUrl = resolved.proxyUrl;
        return embeddingOk();
      }) as typeof fetch;

      try {
        const res = await providerEmbeddingsRoute.POST(
          makeScopedEmbeddingRequest("github", {
            model: "github/text-embedding-3-small",
            input: "via proxy",
          }),
          { params: Promise.resolve({ provider: "github" }) }
        );
        assert.equal(res.status, 200);
      } finally {
        globalThis.fetch = originalFetch;
        await deactivate(conn.id);
      }

      assert.equal(observedSource, "context");
      assert.ok(
        observedProxyUrl && observedProxyUrl.includes(`${proxyUrl.hostname}:${proxyUrl.port}`),
        `expected connection pinned proxy ${proxyUrl.hostname}:${proxyUrl.port}, got ${observedProxyUrl}`
      );
    }
  );
});

test("handleEmbedding rejects missing tokenField with 401 and never leaks raw OAuth accessToken", async () => {
  const calls: CapturedCall[] = [];
  const restore = installFetch(calls, []);
  try {
    for (const credentials of [
      { accessToken: "gho_secret_oauth", apiKey: "sk-fallback" },
      { accessToken: "gho_secret_oauth", copilotToken: "   ", providerSpecificData: {} },
      { accessToken: "gho_secret_oauth", providerSpecificData: { copilotToken: "" } },
    ]) {
      const result = await handleEmbedding({
        body: { model: "github/text-embedding-3-small", input: "hello" },
        credentials,
        log: null,
      });
      assert.equal(result.success, false);
      assert.equal(result.status, 401);
      assert.equal(
        calls.length,
        0,
        "must make zero upstream fetch calls when tokenField is absent"
      );
    }
  } finally {
    restore();
  }
});

test("createEmbeddingResponse fails with 401 without calling embeddings upstream when Copilot exchange fails", async () => {
  const conn = (await providersDb.createProviderConnection({
    provider: "github",
    authType: "oauth",
    name: "copilot exchange fails",
    accessToken: "gho_never_leak_me",
    isActive: true,
    providerSpecificData: {
      copilotToken: "tid=expired-stale",
      copilotTokenExpiresAt: new Date(Date.now() - 60_000).toISOString(),
    },
  })) as { id: string };

  const embeddingCalls: CapturedCall[] = [];
  const tokenCalls: string[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (url: unknown, init: RequestInit = {}) => {
    const href = String(url);
    if (href === COPILOT_TOKEN_URL) {
      tokenCalls.push(href);
      return new Response("upstream error", { status: 502 });
    }
    embeddingCalls.push({
      url: href,
      headers: { ...((init.headers as Record<string, string>) || {}) },
      body: JSON.parse(String(init.body || "{}")),
    });
    return embeddingOk();
  }) as typeof fetch;

  try {
    const res = await createEmbeddingResponse({
      model: "github/text-embedding-3-small",
      input: "do not leak",
    });
    assert.equal(res.status, 401);
    assert.ok(tokenCalls.length >= 1, "must attempt Copilot token exchange");
    assert.equal(
      embeddingCalls.length,
      0,
      "must never send raw OAuth accessToken or expired copilotToken to embeddings endpoint"
    );
  } finally {
    globalThis.fetch = originalFetch;
    await deactivate(conn.id);
  }
});

test("copilotTokenExpiresAt normalization handles ISO-8601, ms epochs, numeric strings, top-level, and garbage", async () => {
  const now = Date.now();
  const expiredIso = new Date(now - 60_000).toISOString();
  const futureIso = new Date(now + 3_600_000).toISOString();
  const expiredMs = now - 60_000;
  const futureMs = now + 3_600_000;
  const expiredSec = Math.floor(now / 1000) - 60;
  const futureSec = Math.floor(now / 1000) + 3600;

  // hasUsableCopilotToken unit assertions
  assert.equal(
    hasUsableCopilotToken(
      { copilotToken: "tid=x", providerSpecificData: { copilotTokenExpiresAt: expiredIso } },
      now
    ),
    false
  );
  assert.equal(
    hasUsableCopilotToken({ copilotToken: "tid=x", copilotTokenExpiresAt: expiredIso }, now),
    false
  );
  assert.equal(
    hasUsableCopilotToken(
      { copilotToken: "tid=x", providerSpecificData: { copilotTokenExpiresAt: expiredMs } },
      now
    ),
    false
  );
  assert.equal(
    hasUsableCopilotToken({ copilotToken: "tid=x", copilotTokenExpiresAt: expiredMs }, now),
    false
  );
  assert.equal(
    hasUsableCopilotToken(
      { copilotToken: "tid=x", providerSpecificData: { copilotTokenExpiresAt: String(expiredMs) } },
      now
    ),
    false
  );
  assert.equal(
    hasUsableCopilotToken(
      { copilotToken: "tid=x", providerSpecificData: { copilotTokenExpiresAt: expiredSec } },
      now
    ),
    false
  );
  assert.equal(
    hasUsableCopilotToken(
      { copilotToken: "tid=x", providerSpecificData: { copilotTokenExpiresAt: 0 } },
      now
    ),
    false
  );
  assert.equal(
    hasUsableCopilotToken(
      { copilotToken: "tid=x", providerSpecificData: { copilotTokenExpiresAt: "not-a-date" } },
      now
    ),
    false
  );
  assert.equal(
    hasUsableCopilotToken(
      {
        copilotToken: "tid=x",
        copilotTokenExpiresAt: expiredIso,
        providerSpecificData: { copilotTokenExpiresAt: "" },
      },
      now
    ),
    false
  );
  assert.equal(
    hasUsableCopilotToken(
      { copilotToken: "tid=x", providerSpecificData: { copilotTokenExpiresAt: futureIso } },
      now
    ),
    true
  );
  assert.equal(
    hasUsableCopilotToken(
      { copilotToken: "tid=x", providerSpecificData: { copilotTokenExpiresAt: futureMs } },
      now
    ),
    true
  );
  assert.equal(
    hasUsableCopilotToken(
      { copilotToken: "tid=x", providerSpecificData: { copilotTokenExpiresAt: futureSec } },
      now
    ),
    true
  );
  assert.equal(hasUsableCopilotToken({ copilotToken: "tid=x" }, now), true);

  // checkAndRefreshToken refreshes expired ISO-8601 and ms epochs (nested and top-level) and skips fresh ones.
  const calls: CapturedCall[] = [];
  const tokenCalls: string[] = [];
  const restore = installFetch(calls, tokenCalls, "tid=renewed-norm");
  try {
    for (const creds of [
      {
        accessToken: "gho_iso",
        providerSpecificData: { copilotToken: "tid=old", copilotTokenExpiresAt: expiredIso },
      },
      {
        accessToken: "gho_top_iso",
        copilotToken: "tid=old",
        copilotTokenExpiresAt: expiredIso,
      },
      {
        accessToken: "gho_ms",
        providerSpecificData: { copilotToken: "tid=old", copilotTokenExpiresAt: expiredMs },
      },
      {
        accessToken: "gho_top_ms",
        copilotToken: "tid=old",
        copilotTokenExpiresAt: expiredMs,
      },
      {
        accessToken: "gho_zero",
        copilotToken: "tid=old",
        copilotTokenExpiresAt: 0,
      },
    ]) {
      tokenCalls.length = 0;
      const updated = await tokenRefresh.checkAndRefreshToken("github", creds);
      assert.equal(tokenCalls.length, 1, "expired expiry format must trigger refresh");
      assert.equal(updated.copilotToken, "tid=renewed-norm");
      assert.equal(updated.providerSpecificData?.copilotToken, "tid=renewed-norm");
      assert.equal(typeof updated.copilotTokenExpiresAt, "number");
    }

    for (const freshCreds of [
      {
        accessToken: "gho_fresh_iso",
        providerSpecificData: { copilotToken: "tid=stay", copilotTokenExpiresAt: futureIso },
      },
      {
        accessToken: "gho_fresh_ms",
        providerSpecificData: { copilotToken: "tid=stay", copilotTokenExpiresAt: futureMs },
      },
    ]) {
      tokenCalls.length = 0;
      const updated = await tokenRefresh.checkAndRefreshToken("github", freshCreds);
      assert.equal(tokenCalls.length, 0, "fresh ISO/ms expiry must not trigger refresh");
      assert.equal(updated.providerSpecificData?.copilotToken, "tid=stay");
    }

    // Sibling consistency: GithubExecutor.needsRefresh & refreshGithubCopilotSubTokenIfNeeded
    const executor = new GithubExecutor();
    assert.equal(
      executor.needsRefresh({ copilotToken: "tid=old", copilotTokenExpiresAt: expiredIso }),
      true
    );
    assert.equal(
      executor.needsRefresh({ copilotToken: "tid=old", copilotTokenExpiresAt: expiredMs }),
      true
    );
    assert.equal(
      executor.needsRefresh({ copilotToken: "tid=old", copilotTokenExpiresAt: 0 }),
      true
    );
    assert.equal(
      executor.needsRefresh({ copilotToken: "tid=fresh", copilotTokenExpiresAt: futureMs }),
      false
    );
    assert.equal(
      executor.needsRefresh({ copilotToken: "tid=fresh", copilotTokenExpiresAt: futureIso }),
      false
    );

    const hcConn = (await providersDb.createProviderConnection({
      provider: "github",
      authType: "oauth",
      name: "copilot hc ms expired",
      accessToken: "gho_hc_ms",
      isActive: true,
      providerSpecificData: {
        copilotToken: "tid=hc-old",
        copilotTokenExpiresAt: expiredMs,
      },
    })) as {
      id: string;
      provider: string;
      accessToken: string;
      providerSpecificData: Record<string, unknown>;
    };
    try {
      tokenCalls.length = 0;
      await refreshGithubCopilotSubTokenIfNeeded({
        conn: hcConn,
        result: { accessToken: "gho_hc_ms" },
        proxyConfig: null,
        healthCheckLog: { info() {}, warn() {}, error() {} },
        log() {},
        logWarn() {},
        logError() {},
        getConnectionLogLabel: () => "copilot hc",
        logPrefix: "[HC]",
      });
      assert.equal(tokenCalls.length, 1, "health check must refresh expired ms copilotToken");
    } finally {
      await deactivate(hcConn.id);
    }
  } finally {
    restore();
  }
});

test("ensureCopilotEmbeddingToken strips an expired token when refresh fails and mints when checkAndRefreshToken skips", async () => {
  const expiredMs = Date.now() - 60_000;
  const futureSec = Math.floor(Date.now() / 1000) + 1800;

  // Case 1: checkAndRefreshToken returns the expired creds unchanged -> ensureCopilotEmbeddingToken mints & persists.
  let persistedUpdate: Record<string, unknown> | null = null;
  const minted = await ensureCopilotEmbeddingToken(
    getEmbeddingProvider("github"),
    "github",
    {
      connectionId: "conn-mint-expired",
      accessToken: "gho_ok",
      copilotToken: "tid=expired",
      copilotTokenExpiresAt: expiredMs,
      providerSpecificData: { copilotToken: "tid=expired", copilotTokenExpiresAt: expiredMs },
    },
    {
      checkAndRefreshToken: async (_p, creds) => creds,
      refreshCopilotToken: async () => ({ token: "tid=fresh-mint", expiresAt: futureSec }),
      updateProviderCredentials: async (_id, update) => {
        persistedUpdate = update;
        return true;
      },
    }
  );
  assert.equal(minted.copilotToken, "tid=fresh-mint");
  assert.equal(minted.copilotTokenExpiresAt, futureSec);
  assert.equal(
    (minted.providerSpecificData as Record<string, unknown>).copilotToken,
    "tid=fresh-mint"
  );
  assert.ok(persistedUpdate, "must persist newly minted copilotToken");

  // Case 2: both refresh and mint fail on an expired token -> strip copilotToken so handler returns 401.
  const stripped = await ensureCopilotEmbeddingToken(
    getEmbeddingProvider("github"),
    "github",
    {
      connectionId: "conn-strip-expired",
      accessToken: "gho_ok",
      copilotToken: "tid=expired-top",
      copilotTokenExpiresAt: new Date(Date.now() - 60_000).toISOString(),
      providerSpecificData: {
        copilotToken: "tid=expired-nested",
        copilotTokenExpiresAt: new Date(Date.now() - 60_000).toISOString(),
      },
    },
    {
      checkAndRefreshToken: async (_p, creds) => creds,
      refreshCopilotToken: async () => null,
      updateProviderCredentials: async () => true,
    }
  );
  assert.equal(stripped.copilotToken, undefined);
  assert.equal((stripped.providerSpecificData as Record<string, unknown>).copilotToken, undefined);
});
