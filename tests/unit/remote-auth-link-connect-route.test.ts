import test from "node:test";
import assert from "node:assert/strict";
import { setupSettingsFixture } from "./_mocks/settings.ts";

const fixture = setupSettingsFixture("remote-auth-link-connect");
process.env.OMNIROUTE_DISABLE_REDIS_AUTH_CACHE = "1";
process.env.CLAUDE_OAUTH_CLIENT_ID = "9d1c250a-e61b-44d9-88ed-5944d1962f5e";

const core = await import("../../src/lib/db/core.ts");
const settingsDb = await import("../../src/lib/db/settings.ts");
const models = await import("../../src/models/index.ts");
const { isPublicApiRoute } = await import("../../src/shared/constants/publicApiRoutes.ts");
const { classifyRoute } = await import("../../src/server/authz/classify.ts");
const {
  createDeviceFlowTicket,
  peekDeviceFlowTicket,
  getDeviceFlowTicketStatus,
  resetDeviceFlowRateLimitForTests,
  getDeviceFlowRateLimitSizeForTests,
} = await import("../../src/lib/oauth/deviceFlowTickets.ts");
const { CLAUDE_CONFIG } = await import("../../src/lib/oauth/constants/oauth.ts");

const originalFetch = globalThis.fetch;

test.beforeEach(async () => {
  await fixture.resetStorage();
  await settingsDb.updateSettings({ requireLogin: false });
  resetDeviceFlowRateLimitForTests();
  globalThis.fetch = originalFetch;
});

test.afterEach(() => {
  globalThis.fetch = originalFetch;
});

test.after(() => {
  core.resetDbInstance();
  fixture.cleanup();
});

test("allowlist and classifier expose /api/connect/ and /connect/ while preserving LOCAL_ONLY exclusions", () => {
  assert.equal(isPublicApiRoute("/api/connect/claude/tok-123", "GET"), true);
  assert.equal(isPublicApiRoute("/api/connect/claude/tok-123", "POST"), true);
  assert.equal(isPublicApiRoute("/api/connect/codex/tok-123", "POST"), true);
  assert.equal(isPublicApiRoute("/api/codex/connect/tok-123", "POST"), true);

  assert.equal(classifyRoute("/api/connect/claude/tok-123", "POST").routeClass, "PUBLIC");
  assert.equal(classifyRoute("/connect/claude/tok-123", "GET").routeClass, "PUBLIC");

  // LOCAL_ONLY exclusions must stay completely intact.
  assert.equal(isPublicApiRoute("/api/oauth/cursor/auto-import", "POST"), false);
  assert.equal(isPublicApiRoute("/api/oauth/kiro/auto-import", "POST"), false);
  assert.equal(classifyRoute("/api/oauth/cursor/auto-import", "POST").routeClass, "MANAGEMENT");
});

test("GET /api/connect/[provider]/[token] returns public payload without leaking PKCE secrets", async () => {
  const connectRoute = await import("../../src/app/api/connect/[provider]/[token]/route.ts");

  const claudePkce = {
    codeVerifier: "secret-verifier-do-not-leak",
    state: "secret-state-do-not-leak",
    redirectUri: CLAUDE_CONFIG.redirectUri,
    authUrl: "https://claude.ai/oauth/authorize?code=true",
  };
  const { token: claudeToken } = createDeviceFlowTicket("claude", undefined, {
    flowKind: "code_paste",
    pkce: claudePkce,
  });
  const { token: codexToken } = createDeviceFlowTicket("codex", undefined, {
    flowKind: "browser_device",
  });

  // Unsupported provider -> 404
  const unsupported = await connectRoute.GET(
    new Request("https://router.example/api/connect/gemini-cli/" + claudeToken),
    { params: Promise.resolve({ provider: "gemini-cli", token: claudeToken }) }
  );
  assert.equal(unsupported.status, 404);

  // Wrong provider for token -> 404
  const wrongProvider = await connectRoute.GET(
    new Request("https://router.example/api/connect/codex/" + claudeToken),
    { params: Promise.resolve({ provider: "codex", token: claudeToken }) }
  );
  assert.equal(wrongProvider.status, 404);

  // Valid claude ticket -> 200 with authUrl and zero secret fields
  const claudeRes = await connectRoute.GET(
    new Request("https://router.example/api/connect/claude/" + claudeToken),
    { params: Promise.resolve({ provider: "claude", token: claudeToken }) }
  );
  assert.equal(claudeRes.status, 200);
  const claudeBody = (await claudeRes.json()) as Record<string, unknown>;
  assert.equal(claudeBody.valid, true);
  assert.equal(claudeBody.provider, "claude");
  assert.equal(claudeBody.flowKind, "code_paste");
  assert.equal(claudeBody.authUrl, claudePkce.authUrl);
  assert.equal("codeVerifier" in claudeBody, false);
  assert.equal("state" in claudeBody, false);
  assert.equal("pkce" in claudeBody, false);
  assert.equal(JSON.stringify(claudeBody).includes(claudePkce.codeVerifier), false);
  assert.equal(JSON.stringify(claudeBody).includes(claudePkce.state), false);

  // Valid codex ticket -> 200 without authUrl
  const codexRes = await connectRoute.GET(
    new Request("https://router.example/api/connect/codex/" + codexToken),
    { params: Promise.resolve({ provider: "codex", token: codexToken }) }
  );
  assert.equal(codexRes.status, 200);
  const codexBody = (await codexRes.json()) as Record<string, unknown>;
  assert.equal(codexBody.valid, true);
  assert.equal(codexBody.provider, "codex");
  assert.equal(codexBody.flowKind, "browser_device");
  assert.equal("authUrl" in codexBody, false);
});

test("POST /api/connect/claude/[token] exchanges code#state, persists connection, and enforces single-use", async () => {
  const connectRoute = await import("../../src/app/api/connect/[provider]/[token]/route.ts");

  const pkce = {
    codeVerifier: "verifier-xyz-1234567890",
    state: "expected-state-987654321",
    redirectUri: CLAUDE_CONFIG.redirectUri,
    authUrl: "https://claude.ai/oauth/authorize?code=true",
  };
  const { token } = createDeviceFlowTicket("claude", undefined, {
    flowKind: "code_paste",
    pkce,
  });

  const capturedCalls: Array<{ url: string; body?: Record<string, unknown> }> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === CLAUDE_CONFIG.tokenUrl) {
      capturedCalls.push({ url, body: JSON.parse(String(init?.body)) as Record<string, unknown> });
      return new Response(
        JSON.stringify({
          access_token: "claude-access-tok-1",
          refresh_token: "claude-refresh-tok-1",
          expires_in: 3600,
          scope: CLAUDE_CONFIG.scopes.join(" "),
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }
    if (url.includes("/api/claude_cli/bootstrap")) {
      capturedCalls.push({ url });
      return new Response(
        JSON.stringify({
          oauth_account: {
            account_uuid: "acct-uuid-1",
            account_email: "alice@example.com",
            organization_uuid: "org-uuid-1",
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }
    throw new Error(`Unexpected fetch URL: ${url}`);
  }) as typeof fetch;

  const res = await connectRoute.POST(
    new Request(`https://router.example/api/connect/claude/${token}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: `code_abc_123#${pkce.state}` }),
    }),
    { params: Promise.resolve({ provider: "claude", token }) }
  );

  assert.equal(res.status, 200);
  const body = (await res.json()) as {
    success: boolean;
    connection: { id: string; provider: string; email: string | null };
  };
  assert.equal(body.success, true);
  assert.equal(body.connection.provider, "claude");
  assert.equal(body.connection.email, "alice@example.com");

  // Verify token exchange received clean code, matching state, server-side verifier, hosted redirect_uri
  assert.equal(capturedCalls[0].url, CLAUDE_CONFIG.tokenUrl);
  assert.equal(capturedCalls[0].body?.code, "code_abc_123");
  assert.equal(capturedCalls[0].body?.state, pkce.state);
  assert.equal(capturedCalls[0].body?.code_verifier, pkce.codeVerifier);
  assert.equal(capturedCalls[0].body?.redirect_uri, CLAUDE_CONFIG.redirectUri);

  // Verify connection persisted in DB with camelCase tokens
  const saved = await models.getProviderConnectionById(body.connection.id);
  assert.ok(saved);
  assert.equal(saved.provider, "claude");
  assert.equal(saved.email, "alice@example.com");
  assert.equal(saved.accessToken, "claude-access-tok-1");
  assert.equal(saved.refreshToken, "claude-refresh-tok-1");

  // Verify ticket status updated to completed
  const status = getDeviceFlowTicketStatus(token, "claude");
  assert.equal(status.status, "completed");
  assert.equal(status.result?.connectionId, body.connection.id);
  assert.equal(status.result?.email, "alice@example.com");

  // Second attempt on same token -> 410 Gone (single-use)
  const replayRes = await connectRoute.POST(
    new Request(`https://router.example/api/connect/claude/${token}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: `code_abc_123#${pkce.state}` }),
    }),
    { params: Promise.resolve({ provider: "claude", token }) }
  );
  assert.equal(replayRes.status, 410);
});

test("POST /api/connect/claude/[token] rejects missing, mismatched, or conflicting state before exchange and releases ticket", async () => {
  const connectRoute = await import("../../src/app/api/connect/[provider]/[token]/route.ts");

  const pkce = {
    codeVerifier: "verifier-state-check",
    state: "expected-state-abc",
    redirectUri: CLAUDE_CONFIG.redirectUri,
    authUrl: "https://claude.ai/oauth/authorize?code=true",
  };
  const { token } = createDeviceFlowTicket("claude", undefined, {
    flowKind: "code_paste",
    pkce,
  });

  let fetchCalled = false;
  globalThis.fetch = (async () => {
    fetchCalled = true;
    throw new Error("exchangeTokens must not be called on invalid state");
  }) as typeof fetch;

  const badPayloads = [
    { code: "bare_code_without_state" },
    { code: "code_only", state: "wrong-state" },
    { code: "code_with#wrong-state" },
    { code: `code_with#${pkce.state}`, state: "different-body-state" },
  ];

  for (const payload of badPayloads) {
    const res = await connectRoute.POST(
      new Request(`https://router.example/api/connect/claude/${token}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      }),
      { params: Promise.resolve({ provider: "claude", token }) }
    );
    assert.equal(res.status, 400, `expected 400 for ${JSON.stringify(payload)}`);
    assert.equal(fetchCalled, false, "fetch must not be called on invalid state");
    assert.equal(
      peekDeviceFlowTicket(token)?.status,
      "pending",
      "ticket must be released back to pending after state rejection"
    );
  }
});

test("POST /api/connect/claude/[token] releases ticket on upstream exchange failure and enforces 429 rate limit without claiming ticket", async () => {
  const connectRoute = await import("../../src/app/api/connect/[provider]/[token]/route.ts");

  const pkce = {
    codeVerifier: "verifier-retry-test",
    state: "expected-state-retry",
    redirectUri: CLAUDE_CONFIG.redirectUri,
    authUrl: "https://claude.ai/oauth/authorize?code=true",
  };
  const { token } = createDeviceFlowTicket("claude", undefined, {
    flowKind: "code_paste",
    pkce,
  });

  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ error: "invalid_grant" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    })) as typeof fetch;

  // First 10 attempts fail upstream (400) and release ticket back to pending
  for (let i = 0; i < 10; i++) {
    const res = await connectRoute.POST(
      new Request(`https://router.example/api/connect/claude/${token}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: "bad_code", state: pkce.state }),
      }),
      { params: Promise.resolve({ provider: "claude", token }) }
    );
    assert.equal(res.status, 400, `attempt ${i + 1} should return 400`);
    assert.equal(peekDeviceFlowTicket(token)?.status, "pending");
  }

  // 11th attempt must return 429 with Retry-After and leave ticket pending
  const limited = await connectRoute.POST(
    new Request(`https://router.example/api/connect/claude/${token}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: "good_code", state: pkce.state }),
    }),
    { params: Promise.resolve({ provider: "claude", token }) }
  );
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get("Retry-After")) >= 1);
  assert.equal(peekDeviceFlowTicket(token)?.status, "pending");
});

test("POST /api/connect/codex/[token] and legacy /api/codex/connect/[token] complete browser_device tickets", async () => {
  const connectRoute = await import("../../src/app/api/connect/[provider]/[token]/route.ts");
  const legacyCodexRoute = await import("../../src/app/api/codex/connect/[token]/route.ts");

  const { token: t1 } = createDeviceFlowTicket("codex", undefined, { flowKind: "browser_device" });
  const res1 = await connectRoute.POST(
    new Request(`https://router.example/api/connect/codex/${t1}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ access_token: "codex-tok-1", expires_in: 3600 }),
    }),
    { params: Promise.resolve({ provider: "codex", token: t1 }) }
  );
  assert.equal(res1.status, 200);
  assert.equal(getDeviceFlowTicketStatus(t1, "codex").status, "completed");

  const { token: t2 } = createDeviceFlowTicket("codex", undefined, { flowKind: "browser_device" });
  const res2 = await legacyCodexRoute.POST(
    new Request(`https://router.example/api/codex/connect/${t2}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ access_token: "codex-tok-2", expires_in: 3600 }),
    }),
    { params: Promise.resolve({ token: t2 }) }
  );
  assert.equal(res2.status, 200);
  assert.equal(getDeviceFlowTicketStatus(t2, "codex").status, "completed");
});

test("POST connect routes reject unknown and cross-provider tokens with 410 without allocating rate-limit state", async () => {
  const connectRoute = await import("../../src/app/api/connect/[provider]/[token]/route.ts");
  const legacyCodexRoute = await import("../../src/app/api/codex/connect/[token]/route.ts");

  const pkce = {
    codeVerifier: "verifier-unknown-token-guard",
    state: "state-unknown-token-guard",
    redirectUri: CLAUDE_CONFIG.redirectUri,
    authUrl: "https://claude.ai/oauth/authorize?code=true",
  };
  const { token: claudeToken } = createDeviceFlowTicket("claude", undefined, {
    flowKind: "code_paste",
    pkce,
  });

  // Unknown tokens on both public endpoints must return 410 and allocate 0 rate-limit entries
  for (let i = 0; i < 15; i++) {
    const unknownRes = await connectRoute.POST(
      new Request(`https://router.example/api/connect/claude/missing-${i}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: "abc" }),
      }),
      { params: Promise.resolve({ provider: "claude", token: `missing-${i}` }) }
    );
    assert.equal(unknownRes.status, 410);

    const legacyUnknownRes = await legacyCodexRoute.POST(
      new Request(`https://router.example/api/codex/connect/missing-codex-${i}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ access_token: "tok" }),
      }),
      { params: Promise.resolve({ token: `missing-codex-${i}` }) }
    );
    assert.equal(legacyUnknownRes.status, 410);
  }
  assert.equal(
    getDeviceFlowRateLimitSizeForTests(),
    0,
    "unknown tokens must not allocate rate-limit entries"
  );

  // Cross-provider attempts against a live Claude ticket must return 410 and never exhaust Claude's budget
  for (let i = 0; i < 12; i++) {
    const wrongDynamic = await connectRoute.POST(
      new Request(`https://router.example/api/connect/codex/${claudeToken}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ access_token: "codex-tok" }),
      }),
      { params: Promise.resolve({ provider: "codex", token: claudeToken }) }
    );
    assert.equal(wrongDynamic.status, 410);

    const wrongLegacy = await legacyCodexRoute.POST(
      new Request(`https://router.example/api/codex/connect/${claudeToken}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ access_token: "codex-tok" }),
      }),
      { params: Promise.resolve({ token: claudeToken }) }
    );
    assert.equal(wrongLegacy.status, 410);
  }
  assert.equal(
    getDeviceFlowRateLimitSizeForTests(),
    0,
    "cross-provider tokens must not charge rate-limit store"
  );

  // Live Claude ticket still completes on first attempt
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === CLAUDE_CONFIG.tokenUrl) {
      return new Response(
        JSON.stringify({
          access_token: "claude-ok-after-cross-provider",
          refresh_token: "claude-refresh-ok",
          expires_in: 3600,
          scope: CLAUDE_CONFIG.scopes.join(" "),
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }
    return new Response(
      JSON.stringify({
        oauth_account: { account_uuid: "acct-rl-1", account_email: "rl@example.com" },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  }) as typeof fetch;

  const validRes = await connectRoute.POST(
    new Request(`https://router.example/api/connect/claude/${claudeToken}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: `code_ok#${pkce.state}` }),
    }),
    { params: Promise.resolve({ provider: "claude", token: claudeToken }) }
  );
  assert.equal(validRes.status, 200);
});

test("targeted connectionId binds strictly to target row and fails closed if deleted", async () => {
  const connectRoute = await import("../../src/app/api/connect/[provider]/[token]/route.ts");

  // Case A: earlier sibling sharing same email must NOT hijack ticket.connectionId
  const sibling = await models.createProviderConnection({
    provider: "claude",
    authType: "oauth",
    accessToken: "sibling-original-token",
    email: "shared-remote@example.com",
  });
  const target = await models.createProviderConnection({
    provider: "claude",
    authType: "oauth",
    accessToken: "target-original-token",
    email: "target-initial@example.com",
  });
  assert.notEqual(sibling.id, target.id);

  const pkce1 = {
    codeVerifier: "verifier-strict-1",
    state: "state-strict-1",
    redirectUri: CLAUDE_CONFIG.redirectUri,
    authUrl: "https://claude.ai/oauth/authorize?code=true",
  };
  const { token: strictToken } = createDeviceFlowTicket("claude", target.id, {
    flowKind: "code_paste",
    pkce: pkce1,
  });

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === CLAUDE_CONFIG.tokenUrl) {
      return new Response(
        JSON.stringify({
          access_token: "updated-target-token",
          refresh_token: "updated-target-refresh",
          expires_in: 3600,
          scope: CLAUDE_CONFIG.scopes.join(" "),
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }
    return new Response(
      JSON.stringify({
        oauth_account: {
          account_uuid: "acct-shared-1",
          account_email: "shared-remote@example.com",
        },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  }) as typeof fetch;

  const updateRes = await connectRoute.POST(
    new Request(`https://router.example/api/connect/claude/${strictToken}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: `code_strict#${pkce1.state}` }),
    }),
    { params: Promise.resolve({ provider: "claude", token: strictToken }) }
  );
  assert.equal(updateRes.status, 200);
  const updateBody = (await updateRes.json()) as { connection: { id: string } };
  assert.equal(updateBody.connection.id, target.id);
  assert.equal(
    (await models.getProviderConnectionById(sibling.id))?.accessToken,
    "sibling-original-token"
  );
  assert.equal(
    (await models.getProviderConnectionById(target.id))?.accessToken,
    "updated-target-token"
  );

  // Case B: deleting target before redemption must fail closed (410), create 0 new rows, and leave sibling untouched
  await models.deleteProviderConnection(target.id);
  const pkce2 = {
    codeVerifier: "verifier-strict-deleted",
    state: "state-strict-deleted",
    redirectUri: CLAUDE_CONFIG.redirectUri,
    authUrl: "https://claude.ai/oauth/authorize?code=true",
  };
  const { token: deletedClaudeToken } = createDeviceFlowTicket("claude", target.id, {
    flowKind: "code_paste",
    pkce: pkce2,
  });

  const deletedClaudeRes = await connectRoute.POST(
    new Request(`https://router.example/api/connect/claude/${deletedClaudeToken}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: `code_deleted#${pkce2.state}` }),
    }),
    { params: Promise.resolve({ provider: "claude", token: deletedClaudeToken }) }
  );
  assert.equal(deletedClaudeRes.status, 410);
  assert.equal(getDeviceFlowTicketStatus(deletedClaudeToken, "claude").status, "expired");
  const remainingClaude = await models.getProviderConnections({ provider: "claude" });
  assert.equal(remainingClaude.length, 1);
  assert.equal(remainingClaude[0].id, sibling.id);
  assert.equal(remainingClaude[0].accessToken, "sibling-original-token");

  // Same strict fail-closed guarantee for Codex
  const codexTarget = await models.createProviderConnection({
    provider: "codex",
    authType: "oauth",
    accessToken: "codex-target-tok",
    email: "codex-strict@example.com",
  });
  const { token: deletedCodexToken } = createDeviceFlowTicket("codex", codexTarget.id, {
    flowKind: "browser_device",
  });
  await models.deleteProviderConnection(codexTarget.id);

  const deletedCodexRes = await connectRoute.POST(
    new Request(`https://router.example/api/connect/codex/${deletedCodexToken}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ access_token: "new-codex-tok", expires_in: 3600 }),
    }),
    { params: Promise.resolve({ provider: "codex", token: deletedCodexToken }) }
  );
  assert.equal(deletedCodexRes.status, 410);
  assert.equal(getDeviceFlowTicketStatus(deletedCodexToken, "codex").status, "expired");
  assert.equal((await models.getProviderConnections({ provider: "codex" })).length, 0);
});
