import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { SignJWT } from "jose";
import { setupSettingsFixture } from "./_mocks/settings.ts";

const fixture = setupSettingsFixture("remote-auth-link-creation");
process.env.OMNIROUTE_DISABLE_REDIS_AUTH_CACHE = "1";
process.env.CLAUDE_OAUTH_CLIENT_ID = "9d1c250a-e61b-44d9-88ed-5944d1962f5e";

const core = await import("../../src/lib/db/core.ts");
const settingsDb = await import("../../src/lib/db/settings.ts");
const apiKeysDb = await import("../../src/lib/db/apiKeys.ts");
const models = await import("../../src/models/index.ts");
const oauthRoute = await import("../../src/app/api/oauth/[provider]/[action]/route.ts");
const { peekDeviceFlowTicket } = await import("../../src/lib/oauth/deviceFlowTickets.ts");
const { CLAUDE_CONFIG } = await import("../../src/lib/oauth/constants/oauth.ts");
const { isPublicApiRoute } = await import("../../src/shared/constants/publicApiRoutes.ts");
const { classifyRoute } = await import("../../src/server/authz/classify.ts");

const ORIGINAL_JWT_SECRET = process.env.JWT_SECRET;
const ORIGINAL_INITIAL_PASSWORD = process.env.INITIAL_PASSWORD;

function restoreAuthEnv() {
  if (ORIGINAL_JWT_SECRET === undefined) delete process.env.JWT_SECRET;
  else process.env.JWT_SECRET = ORIGINAL_JWT_SECRET;
  if (ORIGINAL_INITIAL_PASSWORD === undefined) delete process.env.INITIAL_PASSWORD;
  else process.env.INITIAL_PASSWORD = ORIGINAL_INITIAL_PASSWORD;
}

test.beforeEach(async () => {
  apiKeysDb.resetApiKeyState();
  await fixture.resetStorage();
  restoreAuthEnv();
  await settingsDb.updateSettings({ requireLogin: false });
});

test.after(() => {
  restoreAuthEnv();
  apiKeysDb.resetApiKeyState();
  core.resetDbInstance();
  fixture.cleanup();
});

function makePostRequest(provider: string, action: string, body: unknown) {
  return new Request(`https://router.example/api/oauth/${provider}/${action}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-forwarded-host": "router.example",
      "x-forwarded-proto": "https",
    },
    body: JSON.stringify(body),
  });
}

test("POST /api/oauth/claude/public-link creates code_paste ticket with server-side PKCE and no leaked secrets", async () => {
  const res = await oauthRoute.POST(makePostRequest("claude", "public-link", {}), {
    params: Promise.resolve({ provider: "claude", action: "public-link" }),
  });

  assert.equal(res.status, 200);
  const body = (await res.json()) as Record<string, unknown>;

  assert.equal(body.url, `https://router.example/connect/claude/${String(body.token)}`);
  assert.ok(typeof body.token === "string" && body.token.length >= 32);
  assert.ok(typeof body.expiresAt === "string");
  assert.equal("codeVerifier" in body, false);
  assert.equal("state" in body, false);
  assert.equal("pkce" in body, false);

  const ticket = peekDeviceFlowTicket(body.token);
  assert.ok(ticket);
  assert.equal(ticket!.provider, "claude");
  assert.equal(ticket!.flowKind, "code_paste");
  assert.ok(ticket!.pkce, "claude ticket must store server-side PKCE data");

  const pkce = ticket!.pkce!;
  assert.equal(pkce.redirectUri, CLAUDE_CONFIG.redirectUri);
  assert.ok(pkce.codeVerifier.length >= 32);
  assert.ok(pkce.state.length >= 32);

  const authUrl = new URL(pkce.authUrl);
  assert.equal(`${authUrl.origin}${authUrl.pathname}`, CLAUDE_CONFIG.authorizeUrl);
  assert.equal(authUrl.searchParams.get("redirect_uri"), CLAUDE_CONFIG.redirectUri);
  // prompt=login was removed: it forced Anthropic's IdP into the email
  // magic-link re-auth path (6-digit code) instead of reusing the browser's
  // claude.ai session, breaking remote auth links. Claude Code CLI never sends it.
  assert.equal(authUrl.searchParams.get("prompt"), null);
  assert.equal(authUrl.searchParams.get("code_challenge_method"), "S256");
  assert.equal(authUrl.searchParams.get("scope"), CLAUDE_CONFIG.scopes.join(" "));
  assert.equal(authUrl.searchParams.get("state"), pkce.state);

  const expectedChallenge = crypto
    .createHash("sha256")
    .update(pkce.codeVerifier)
    .digest("base64url");
  assert.equal(authUrl.searchParams.get("code_challenge"), expectedChallenge);
});

test("POST /api/oauth/codex/public-link keeps browser_device flowKind and /connect/codex/ URL", async () => {
  const res = await oauthRoute.POST(makePostRequest("codex", "public-link", {}), {
    params: Promise.resolve({ provider: "codex", action: "public-link" }),
  });

  assert.equal(res.status, 200);
  const body = (await res.json()) as { url: string; token: string };
  assert.equal(body.url, `https://router.example/connect/codex/${body.token}`);

  const ticket = peekDeviceFlowTicket(body.token);
  assert.ok(ticket);
  assert.equal(ticket!.provider, "codex");
  assert.equal(ticket!.flowKind, "browser_device");
  assert.equal(ticket!.pkce, undefined);
});

test("POST /api/oauth/[unsupported]/public-link rejects out-of-scope providers", async () => {
  for (const provider of ["gemini-cli", "antigravity", "openai"]) {
    const res = await oauthRoute.POST(makePostRequest(provider, "public-link", {}), {
      params: Promise.resolve({ provider, action: "public-link" }),
    });
    assert.equal(res.status, 400, `${provider} should be rejected with 400`);
  }
});

test("POST /api/oauth/claude/device-complete stays rejected (browser device flow is codex-only)", async () => {
  const res = await oauthRoute.POST(
    makePostRequest("claude", "device-complete", { access_token: "tok-123" }),
    { params: Promise.resolve({ provider: "claude", action: "device-complete" }) }
  );
  assert.equal(res.status, 400);
});

test("POST /api/oauth/claude/public-link validates body and checks connectionId provider ownership", async () => {
  // Invalid connectionId shape
  const invalidRes = await oauthRoute.POST(
    makePostRequest("claude", "public-link", { connectionId: 12345 }),
    { params: Promise.resolve({ provider: "claude", action: "public-link" }) }
  );
  assert.equal(invalidRes.status, 400);

  // Create a codex connection and a claude connection in isolated DB
  const codexConn = await models.createProviderConnection({
    provider: "codex",
    authType: "oauth",
    accessToken: "codex-access",
    email: "codex@example.com",
  });
  const claudeConn = await models.createProviderConnection({
    provider: "claude",
    authType: "oauth",
    accessToken: "claude-access",
    email: "claude@example.com",
  });

  // Mismatched provider connectionId -> 400
  const mismatchRes = await oauthRoute.POST(
    makePostRequest("claude", "public-link", { connectionId: codexConn.id }),
    { params: Promise.resolve({ provider: "claude", action: "public-link" }) }
  );
  assert.equal(mismatchRes.status, 400);

  // Matching provider connectionId -> 200 and bound to ticket
  const okRes = await oauthRoute.POST(
    makePostRequest("claude", "public-link", { connectionId: claudeConn.id }),
    { params: Promise.resolve({ provider: "claude", action: "public-link" }) }
  );
  assert.equal(okRes.status, 200);
  const okBody = (await okRes.json()) as { token: string };
  assert.equal(peekDeviceFlowTicket(okBody.token)?.connectionId, claudeConn.id);
});

test("GET /api/oauth/[provider]/public-link-status gates provider and isolates cross-provider tickets", async () => {
  const createRes = await oauthRoute.POST(makePostRequest("claude", "public-link", {}), {
    params: Promise.resolve({ provider: "claude", action: "public-link" }),
  });
  assert.equal(createRes.status, 200);
  const { token } = (await createRes.json()) as { token: string };

  // Same provider -> pending
  const claudeStatusRes = await oauthRoute.GET(
    new Request(
      `https://router.example/api/oauth/claude/public-link-status?token=${encodeURIComponent(token)}`
    ),
    { params: Promise.resolve({ provider: "claude", action: "public-link-status" }) }
  );
  assert.equal(claudeStatusRes.status, 200);
  assert.deepEqual(await claudeStatusRes.json(), { status: "pending", connection: null });

  // Different supported provider -> expired
  const codexStatusRes = await oauthRoute.GET(
    new Request(
      `https://router.example/api/oauth/codex/public-link-status?token=${encodeURIComponent(token)}`
    ),
    { params: Promise.resolve({ provider: "codex", action: "public-link-status" }) }
  );
  assert.equal(codexStatusRes.status, 200);
  assert.deepEqual(await codexStatusRes.json(), { status: "expired", connection: null });

  // Unsupported provider -> 400
  const unsupportedRes = await oauthRoute.GET(
    new Request(
      `https://router.example/api/oauth/gemini-cli/public-link-status?token=${encodeURIComponent(token)}`
    ),
    { params: Promise.resolve({ provider: "gemini-cli", action: "public-link-status" }) }
  );
  assert.equal(unsupportedRes.status, 400);
});

test("public-link and public-link-status classify as MANAGEMENT while visitor/oauth callbacks stay PUBLIC", () => {
  for (const [pathname, method] of [
    ["/api/oauth/claude/public-link", "POST"],
    ["/api/oauth/codex/public-link", "POST"],
    ["/api/oauth/claude/public-link/", "POST"],
    ["/api/oauth/claude/public-link-status", "GET"],
    ["/api/oauth/codex/public-link-status", "GET"],
    ["/api/oauth/claude/public-link-status/", "GET"],
    ["/api/oauth/claude/%70ublic-link", "POST"],
    ["/api/oauth/codex/%50ublic%2Dlink", "POST"],
    ["/api/oauth/claude/public%2Dlink%2Dstatus", "GET"],
    ["/api/oauth/codex/%70ublic-link-status/", "GET"],
    ["/api/oauth/claude//public-link", "POST"],
    ["/api/oauth/claude/%ZZ", "POST"],
  ] as const) {
    assert.equal(
      isPublicApiRoute(pathname, method),
      false,
      `${method} ${pathname} must not be PUBLIC`
    );
    assert.equal(
      classifyRoute(pathname, method).routeClass,
      "MANAGEMENT",
      `${method} ${pathname} must classify MANAGEMENT`
    );
  }

  assert.equal(isPublicApiRoute("/api/oauth/claude/callback", "GET"), true);
  assert.equal(isPublicApiRoute("/api/connect/claude/tok-123", "POST"), true);
  assert.equal(classifyRoute("/api/connect/claude/tok-123", "POST").routeClass, "PUBLIC");
});

test("public-link and public-link-status enforce requireManagementAuth when auth is enabled", async () => {
  await settingsDb.updateSettings({ requireLogin: true, setupComplete: true });
  process.env.INITIAL_PASSWORD = "test-initial-admin-password";
  process.env.JWT_SECRET = "test-jwt-secret-remote-auth-links-001";

  const infKey = await apiKeysDb.createApiKey("inference-only", "machine-inf-1", []);
  const mgmtKey = await apiKeysDb.createApiKey("manage-key", "machine-mgmt-1", ["manage"]);
  assert.ok(infKey?.key && mgmtKey?.key);

  const jwt = await new SignJWT({ authenticated: true })
    .setProtectedHeader({ alg: "HS256" })
    .setExpirationTime("1h")
    .sign(new TextEncoder().encode(process.env.JWT_SECRET));
  const cookieHeader = `auth_token=${jwt}`;

  const postWithHeaders = (headers: HeadersInit = {}, query = "") =>
    oauthRoute.POST(
      new Request(`https://router.example/api/oauth/claude/public-link${query}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-forwarded-host": "router.example",
          "x-forwarded-proto": "https",
          ...headers,
        },
        body: JSON.stringify({}),
      }),
      { params: Promise.resolve({ provider: "claude", action: "public-link" }) }
    );

  const getStatusWithHeaders = (token: string, headers: HeadersInit = {}, extraQuery = "") =>
    oauthRoute.GET(
      new Request(
        `https://router.example/api/oauth/claude/public-link-status?token=${encodeURIComponent(token)}${extraQuery}`,
        { headers }
      ),
      { params: Promise.resolve({ provider: "claude", action: "public-link-status" }) }
    );

  // Unauthenticated -> 401
  assert.equal((await postWithHeaders()).status, 401);
  assert.equal((await getStatusWithHeaders("some-token")).status, 401);

  // Inference-only Bearer key -> 403
  assert.equal((await postWithHeaders({ Authorization: `Bearer ${infKey.key}` })).status, 403);
  assert.equal(
    (await getStatusWithHeaders("some-token", { Authorization: `Bearer ${infKey.key}` })).status,
    403
  );

  // URL-borne ?api_key= manage key must NOT authenticate management routes -> 401
  assert.equal(
    (await postWithHeaders({}, `?api_key=${encodeURIComponent(mgmtKey.key)}`)).status,
    401
  );
  assert.equal(
    (await getStatusWithHeaders("some-token", {}, `&api_key=${encodeURIComponent(mgmtKey.key)}`))
      .status,
    401
  );

  // Manage-scoped Bearer key -> 200
  const mgmtPostRes = await postWithHeaders({ Authorization: `Bearer ${mgmtKey.key}` });
  assert.equal(mgmtPostRes.status, 200);
  const mgmtBody = (await mgmtPostRes.json()) as { token: string };
  assert.equal(
    (await getStatusWithHeaders(mgmtBody.token, { Authorization: `Bearer ${mgmtKey.key}` })).status,
    200
  );

  // Valid dashboard session cookie -> 200
  const cookiePostRes = await postWithHeaders({ Cookie: cookieHeader });
  assert.equal(cookiePostRes.status, 200);
  const cookieBody = (await cookiePostRes.json()) as { token: string };
  assert.equal(
    (await getStatusWithHeaders(cookieBody.token, { Cookie: cookieHeader })).status,
    200
  );
});

test("POST /api/oauth/claude/public-link fails closed for nonexistent or non-OAuth connectionId", async () => {
  const missingRes = await oauthRoute.POST(
    makePostRequest("claude", "public-link", { connectionId: "nonexistent-conn-id" }),
    { params: Promise.resolve({ provider: "claude", action: "public-link" }) }
  );
  assert.equal(missingRes.status, 404);

  const apiKeyConn = await models.createProviderConnection({
    provider: "claude",
    authType: "apikey",
    apiKey: "sk-ant-test-not-oauth",
    name: "Claude API Key Row",
  });
  const nonOAuthRes = await oauthRoute.POST(
    makePostRequest("claude", "public-link", { connectionId: apiKeyConn.id }),
    { params: Promise.resolve({ provider: "claude", action: "public-link" }) }
  );
  assert.equal(nonOAuthRes.status, 400);
});

test("encoded public-link and public-link-status paths are rejected under unconfigured bootstrap settings", async () => {
  const previousSettings = await settingsDb.getSettings();
  const previousInitialPassword = process.env.INITIAL_PASSWORD;

  try {
    delete process.env.INITIAL_PASSWORD;
    await settingsDb.updateSettings({
      requireLogin: true,
      setupComplete: false,
      password: "",
      oidcEnabled: false,
    });

    const postRes = await oauthRoute.POST(
      new Request("https://router.example/api/oauth/claude/%70ublic-link", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-forwarded-for": "203.0.113.10",
          "x-forwarded-host": "router.example",
          "x-forwarded-proto": "https",
        },
        body: JSON.stringify({}),
      }),
      { params: Promise.resolve({ provider: "claude", action: "public-link" }) }
    );
    assert.equal(postRes.status, 401);

    const getRes = await oauthRoute.GET(
      new Request("https://router.example/api/oauth/claude/%70ublic-link-status?token=fake-tok", {
        method: "GET",
        headers: {
          "x-forwarded-for": "203.0.113.10",
          "x-forwarded-host": "router.example",
          "x-forwarded-proto": "https",
        },
      }),
      { params: Promise.resolve({ provider: "claude", action: "public-link-status" }) }
    );
    assert.equal(getRes.status, 401);
  } finally {
    if (previousInitialPassword === undefined) delete process.env.INITIAL_PASSWORD;
    else process.env.INITIAL_PASSWORD = previousInitialPassword;
    await settingsDb.updateSettings({
      requireLogin: previousSettings.requireLogin ?? false,
      setupComplete: previousSettings.setupComplete ?? false,
      password: previousSettings.password ?? null,
      oidcEnabled: previousSettings.oidcEnabled === true,
    });
  }
});
