/**
 * #15201 — regression tests proving tokenHealthCheck.checkConnection failure paths
 * (HTTP 429 else-branch, transient network timeout catch-branch, and non-transient
 * error catch-branch) serialize and check credential supersession so stale errors
 * never overwrite freshly reauthorized credentials, scopes, earliestRefreshAt, or testStatus.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateKeyPair, exportJWK, SignJWT } from "jose";

const dataDir = mkdtempSync(join(tmpdir(), "omniroute-hc-reauth-race-"));
process.env.DATA_DIR = dataDir;
process.env.STORAGE_ENCRYPTION_KEY = "hc-reauth-race-test-only-encryption-key";
process.env.JWT_SECRET = "hc-reauth-race-test-only-dashboard-secret";

const { POST: sessionPost } = await import("../../src/app/api/oauth/chatgpt/session/route.ts");
const { CHATGPT_ISSUER, CHATGPT_PLAN_SCOPE, CHATGPT_SCOPES, CHATGPT_TOKEN_URL } =
  await import("../../open-sse/config/chatgpt.ts");
const { ChatGptExecutor } = await import("../../open-sse/executors/chatgpt.ts");
const { _clearTokenRotationMap, _resetCasGuardStats } =
  await import("../../open-sse/services/tokenRefresh.ts");
const { checkConnection, stopTokenHealthCheck } = await import("../../src/lib/tokenHealthCheck.ts");
const db = await import("../../src/lib/db/providers.ts");
const core = await import("../../src/lib/db/core.ts");

stopTokenHealthCheck();

const ORIGIN = "https://router.example";
const KID = "hc-reauth-race-key";
const { privateKey, publicKey } = await generateKeyPair("RS256");
const jwksBody = { keys: [{ ...(await exportJWK(publicKey)), kid: KID, alg: "RS256" }] };
const sessionToken = await new SignJWT({ authenticated: true })
  .setProtectedHeader({ alg: "HS256" })
  .setExpirationTime("30d")
  .sign(new TextEncoder().encode(process.env.JWT_SECRET));

test.after(() => {
  stopTokenHealthCheck();
  core.resetDbInstance();
  rmSync(dataDir, { recursive: true, force: true });
});

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function sendSession(body: object) {
  return sessionPost(
    new Request(`${ORIGIN}/api/oauth/chatgpt/session`, {
      method: "POST",
      headers: {
        host: "router.example",
        origin: ORIGIN,
        cookie: `auth_token=${sessionToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    })
  );
}

async function signIdToken(claims: { nonce: string; aud: string; sub: string; email?: string }) {
  return new SignJWT({ nonce: claims.nonce, ...(claims.email ? { email: claims.email } : {}) })
    .setProtectedHeader({ alg: "RS256", kid: KID })
    .setIssuer(CHATGPT_ISSUER)
    .setAudience(claims.aud)
    .setSubject(claims.sub)
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(privateKey);
}

async function startSessionAttempt(connectionId: string) {
  const response = await sendSession({ action: "start", port: 1455, connectionId });
  assert.equal(response.status, 200);
  const { authUrl, state } = (await response.json()) as { authUrl: string; state: string };
  const url = new URL(authUrl);
  return {
    state,
    nonce: url.searchParams.get("nonce")!,
    callback: (params: Record<string, string>) =>
      `http://127.0.0.1:1455/auth/callback?${new URLSearchParams({ state, ...params })}`,
  };
}

type PsdShape = Record<string, unknown> & {
  scopes?: string[];
  earliestRefreshAt?: unknown;
  refreshCircuit?: { streak?: number; transient?: boolean } | null;
  expiredRetry?: unknown;
};

function psdOf(row: { providerSpecificData?: unknown } | null | undefined): PsdShape {
  return (row?.providerSpecificData ?? {}) as PsdShape;
}

async function seedExpiredNarrowChatGptConnection(opts: {
  name: string;
  subject: string;
  clientId: string;
  accessToken: string;
  refreshToken: string;
  testStatus?: string;
}) {
  return db.createProviderConnection({
    provider: "chatgpt",
    authType: "oauth",
    name: opts.name,
    email: `${opts.subject}@example.com`,
    accessToken: opts.accessToken,
    refreshToken: opts.refreshToken,
    idToken: "old-id-token",
    expiresAt: "2020-01-01T00:00:00.000Z",
    tokenExpiresAt: "2020-01-01T00:00:00.000Z",
    isActive: true,
    testStatus: opts.testStatus ?? "expired",
    providerSpecificData: {
      issuer: CHATGPT_ISSUER,
      subject: opts.subject,
      clientId: opts.clientId,
      scopes: ["openid", "profile"],
      earliestRefreshAt: 0,
      expiredRetry: { count: 1, at: "2020-01-01T00:00:00.000Z" },
      autoFetchModels: true,
    },
  });
}

test("checkConnection HTTP 429 failure after concurrent reauth preserves new scopes, earliestRefreshAt, and active status", async (t) => {
  _clearTokenRotationMap();
  _resetCasGuardStats();

  const clientId = "oaiapp_hc_429_race";
  const subject = "user-hc-429-race";
  const oldConn = await seedExpiredNarrowChatGptConnection({
    name: "HC 429 Race",
    subject,
    clientId,
    accessToken: "AT_old_429",
    refreshToken: "RT_old_429",
    testStatus: "expired",
  });
  const connectionId = String(oldConn.id);

  const refreshStarted = deferred<void>();
  const refreshResponse = deferred<Response>();
  let reauthNonce = "";
  const reauthEarliest = 1_900_000_000;

  t.mock.method(globalThis, "fetch", async (input: string | URL, init: RequestInit = {}) => {
    const url = String(input);
    if (url === "https://auth.openai.com/.well-known/jwks.json") return Response.json(jwksBody);
    if (url === CHATGPT_TOKEN_URL) {
      const form = init.body as URLSearchParams;
      if (form.get("grant_type") === "refresh_token") {
        assert.equal(form.get("refresh_token"), "RT_old_429");
        refreshStarted.resolve();
        return refreshResponse.promise;
      }
      assert.equal(form.get("grant_type"), "authorization_code");
      return Response.json({
        access_token: "AT_reauth_429",
        refresh_token: "RT_reauth_429",
        id_token: await signIdToken({
          nonce: reauthNonce,
          aud: clientId,
          sub: subject,
          email: "reauth-429@example.com",
        }),
        token_type: "Bearer",
        expires_in: 7200,
        scope: CHATGPT_SCOPES,
        earliest_refresh_at: reauthEarliest,
      });
    }
    if (url === "https://api.openai.com/v1/models") {
      return Response.json({ models: [{ slug: "gpt-5", visibility: "list" }] });
    }
    if (url === "https://api.openai.com/v1/responses") {
      assert.equal(new Headers(init.headers).get("authorization"), "Bearer AT_reauth_429");
      return new Response(
        'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_ok","status":"completed","output":[]}}\n\n',
        { status: 200, headers: { "content-type": "text/event-stream" } }
      );
    }
    throw new Error(`Unexpected fetch: ${url}`);
  });

  const hcPromise = checkConnection(oldConn);
  await refreshStarted.promise;

  const attempt = await startSessionAttempt(connectionId);
  reauthNonce = attempt.nonce;
  const reauthRes = await sendSession({
    action: "complete-url",
    state: attempt.state,
    callbackUrl: attempt.callback({ code: "code-429-race" }),
  });
  assert.equal(reauthRes.status, 200);

  // Stale health-check refresh now receives HTTP 429 (hits else branch -> buildRefreshFailureUpdate).
  refreshResponse.resolve(Response.json({ error: "rate_limit_exceeded" }, { status: 429 }));
  await hcPromise;

  const finalRow = await db.getProviderConnectionById(connectionId);
  assert.equal(finalRow.accessToken, "AT_reauth_429");
  assert.equal(finalRow.refreshToken, "RT_reauth_429");
  assert.equal(finalRow.testStatus, "active", "stale 429 must not revert testStatus to expired");
  assert.equal(finalRow.isActive, true);
  assert.equal(finalRow.errorCode ?? null, null);
  assert.equal(finalRow.lastError ?? null, null);
  assert.ok(
    Array.isArray(psdOf(finalRow).scopes) && psdOf(finalRow).scopes.includes(CHATGPT_PLAN_SCOPE),
    "newly granted plan scope must survive stale 429 failure"
  );
  assert.equal(psdOf(finalRow).earliestRefreshAt, reauthEarliest);
  assert.equal(psdOf(finalRow).refreshCircuit ?? null, null);
  assert.equal(psdOf(finalRow).expiredRetry ?? null, null);

  // Downstream ChatGptExecutor must NOT fail with 403 plan-scope denial.
  const executor = new ChatGptExecutor();
  const execRes = await executor.execute({
    model: "gpt-5",
    stream: true,
    body: { input: "hello" },
    credentials: { ...finalRow, connectionId },
  });
  const response = execRes instanceof Response ? execRes : execRes.response;
  assert.equal(response.status, 200);
});

test("checkConnection thrown timeout (transient catch branch) after concurrent reauth preserves new credentials and metadata", async (t) => {
  _clearTokenRotationMap();
  _resetCasGuardStats();

  const clientId = "oaiapp_hc_timeout_race";
  const subject = "user-hc-timeout-race";
  const oldConn = await seedExpiredNarrowChatGptConnection({
    name: "HC Timeout Race",
    subject,
    clientId,
    accessToken: "AT_old_timeout",
    refreshToken: "RT_old_timeout",
    testStatus: "expired",
  });
  const connectionId = String(oldConn.id);

  const refreshStarted = deferred<void>();
  const refreshResponse = deferred<Response>();
  let reauthNonce = "";
  const reauthEarliest = 1_950_000_000;

  t.mock.method(globalThis, "fetch", async (input: string | URL, init: RequestInit = {}) => {
    const url = String(input);
    if (url === "https://auth.openai.com/.well-known/jwks.json") return Response.json(jwksBody);
    if (url === CHATGPT_TOKEN_URL) {
      const form = init.body as URLSearchParams;
      if (form.get("grant_type") === "refresh_token") {
        assert.equal(form.get("refresh_token"), "RT_old_timeout");
        refreshStarted.resolve();
        return refreshResponse.promise;
      }
      return Response.json({
        access_token: "AT_reauth_timeout",
        refresh_token: "RT_reauth_timeout",
        id_token: await signIdToken({
          nonce: reauthNonce,
          aud: clientId,
          sub: subject,
          email: "reauth-timeout@example.com",
        }),
        token_type: "Bearer",
        expires_in: 7200,
        scope: CHATGPT_SCOPES,
        earliest_refresh_at: reauthEarliest,
      });
    }
    if (url === "https://api.openai.com/v1/models") {
      return Response.json({ models: [{ slug: "gpt-5", visibility: "list" }] });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  });

  const hcPromise = checkConnection(oldConn);
  await refreshStarted.promise;

  const attempt = await startSessionAttempt(connectionId);
  reauthNonce = attempt.nonce;
  const reauthRes = await sendSession({
    action: "complete-url",
    state: attempt.state,
    callbackUrl: attempt.callback({ code: "code-timeout-race" }),
  });
  assert.equal(reauthRes.status, 200);

  // Stale health-check fetch rejects with TimeoutError (transient catch branch).
  const timeoutErr = Object.assign(new Error("The operation was aborted due to timeout"), {
    name: "TimeoutError",
  });
  refreshResponse.reject(timeoutErr);
  await hcPromise;

  const finalRow = await db.getProviderConnectionById(connectionId);
  assert.equal(finalRow.accessToken, "AT_reauth_timeout");
  assert.equal(finalRow.refreshToken, "RT_reauth_timeout");
  assert.equal(finalRow.testStatus, "active");
  assert.equal(finalRow.errorCode ?? null, null);
  assert.equal(finalRow.lastError ?? null, null);
  assert.ok(psdOf(finalRow).scopes?.includes(CHATGPT_PLAN_SCOPE));
  assert.equal(psdOf(finalRow).earliestRefreshAt, reauthEarliest);
  assert.equal(psdOf(finalRow).refreshCircuit ?? null, null);
  assert.equal(psdOf(finalRow).expiredRetry ?? null, null);
});

test("checkConnection permanent catch branch skips stale overwrite when DB tokens rotated externally", async (t) => {
  _clearTokenRotationMap();
  _resetCasGuardStats();

  const clientId = "oaiapp_hc_ext_err_race";
  const subject = "user-hc-ext-err-race";
  const oldConn = await seedExpiredNarrowChatGptConnection({
    name: "HC External Error Race",
    subject,
    clientId,
    accessToken: "AT_old_ext_err",
    refreshToken: "RT_old_ext_err",
    testStatus: "expired",
  });
  const connectionId = String(oldConn.id);

  const refreshStarted = deferred<void>();
  const refreshResponse = deferred<Response>();

  t.mock.method(globalThis, "fetch", async (input: string | URL) => {
    if (String(input) === CHATGPT_TOKEN_URL) {
      refreshStarted.resolve();
      return refreshResponse.promise;
    }
    throw new Error(`Unexpected fetch: ${input}`);
  });

  const hcPromise = checkConnection(oldConn);
  await refreshStarted.promise;

  // Simulate cross-process credential rotation bypassing local credential generation map.
  const extEarliest = 1_999_000_000;
  await db.updateProviderConnection(connectionId, {
    accessToken: "AT_ext_rotated",
    refreshToken: "RT_ext_rotated",
    testStatus: "active",
    lastError: null,
    errorCode: null,
    providerSpecificData: {
      issuer: CHATGPT_ISSUER,
      subject,
      clientId,
      scopes: [CHATGPT_PLAN_SCOPE],
      earliestRefreshAt: extEarliest,
      refreshCircuit: null,
      expiredRetry: null,
    },
  });

  // Non-transient error (hits catch else branch -> buildRefreshFailureUpdate).
  refreshResponse.reject(new Error("unexpected JSON parse error"));
  await hcPromise;

  const finalRow = await db.getProviderConnectionById(connectionId);
  assert.equal(finalRow.accessToken, "AT_ext_rotated");
  assert.equal(finalRow.refreshToken, "RT_ext_rotated");
  assert.equal(finalRow.testStatus, "active");
  assert.equal(finalRow.errorCode ?? null, null);
  assert.deepEqual(psdOf(finalRow).scopes, [CHATGPT_PLAN_SCOPE]);
  assert.equal(psdOf(finalRow).earliestRefreshAt, extEarliest);
  assert.equal(psdOf(finalRow).refreshCircuit ?? null, null);
});

test("checkConnection still records failure circuit state when NOT superseded (control)", async (t) => {
  _clearTokenRotationMap();
  _resetCasGuardStats();

  const conn429 = await db.createProviderConnection({
    provider: "chatgpt",
    authType: "oauth",
    name: "HC Control 429",
    email: "control-429@example.com",
    accessToken: "AT_ctrl_429",
    refreshToken: "RT_ctrl_429",
    expiresAt: "2020-01-01T00:00:00.000Z",
    isActive: true,
    testStatus: "active",
    providerSpecificData: {
      issuer: CHATGPT_ISSUER,
      subject: "ctrl-429",
      clientId: "oaiapp_ctrl_429",
      scopes: [CHATGPT_PLAN_SCOPE],
    },
  });

  t.mock.method(globalThis, "fetch", async () =>
    Response.json({ error: "rate_limit_exceeded" }, { status: 429 })
  );
  await checkConnection(conn429);

  const after429 = await db.getProviderConnectionById(String(conn429.id));
  assert.equal(after429.errorCode, "refresh_failed");
  assert.equal(psdOf(after429).refreshCircuit?.streak, 1);

  const connTimeout = await db.createProviderConnection({
    provider: "chatgpt",
    authType: "oauth",
    name: "HC Control Timeout",
    email: "control-timeout@example.com",
    accessToken: "AT_ctrl_timeout",
    refreshToken: "RT_ctrl_timeout",
    expiresAt: "2020-01-01T00:00:00.000Z",
    isActive: true,
    testStatus: "active",
    providerSpecificData: {
      issuer: CHATGPT_ISSUER,
      subject: "ctrl-timeout",
      clientId: "oaiapp_ctrl_timeout",
      scopes: [CHATGPT_PLAN_SCOPE],
    },
  });

  t.mock.method(globalThis, "fetch", async () => {
    throw Object.assign(new Error("timed out"), { name: "TimeoutError" });
  });
  await checkConnection(connTimeout);

  const afterTimeout = await db.getProviderConnectionById(String(connTimeout.id));
  assert.equal(afterTimeout.errorCode, "refresh_transient");
  assert.equal(psdOf(afterTimeout).refreshCircuit?.transient, true);
});
