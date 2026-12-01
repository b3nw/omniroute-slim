/**
 * #15201 — hermetic regression tests for the ChatGPT SIWC reauth vs in-flight refresh race guard.
 *
 * Proves that an in-flight refresh (Retest/discovery, manual refresh, direct getAccessToken)
 * cannot overwrite freshly authorized credentials written via `/api/oauth/chatgpt/session`
 * (explicit reauth or implicit upsert) or external/cross-process DB writes, and that reauth
 * invalidates stale rotation-map entries and evicts superseded per-connection mutex entries.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { generateKeyPair, exportJWK, SignJWT } from "jose";

const dataDir = mkdtempSync(join(tmpdir(), "omniroute-siwc-reauth-race-"));
process.env.DATA_DIR = dataDir;
process.env.STORAGE_ENCRYPTION_KEY = "siwc-reauth-race-test-only-encryption-key";
process.env.JWT_SECRET = "siwc-reauth-race-test-only-dashboard-secret";

const { POST: sessionPost } = await import("../../src/app/api/oauth/chatgpt/session/route.ts");
const { POST: manualRefreshPost } =
  await import("../../src/app/api/providers/[id]/refresh/route.ts");
const { CHATGPT_ISSUER, CHATGPT_PLAN_SCOPE, CHATGPT_SCOPES, CHATGPT_TOKEN_URL } =
  await import("../../open-sse/config/chatgpt.ts");
const {
  getAccessToken,
  getCasGuardStats,
  getConnectionCredentialGeneration,
  getConnectionRefreshMutexStatus,
  runSerializedConnectionWrite,
  runWithCasGuard,
  runWithConnectionCredentialWrite,
  runWithOnPersist,
  _clearTokenRotationMap,
  _resetCasGuardStats,
} = await import("../../open-sse/services/tokenRefresh.ts");
const { discoverChatGptModels } = await import("../../src/lib/providerModels/chatgptDiscovery.ts");
const { checkConnection } = await import("../../src/lib/tokenHealthCheck.ts");
const db = await import("../../src/lib/db/providers.ts");
const core = await import("../../src/lib/db/core.ts");

const ORIGIN = "https://router.example";
const KID = "reauth-race-key";
const { privateKey, publicKey } = await generateKeyPair("RS256");
const jwksBody = { keys: [{ ...(await exportJWK(publicKey)), kid: KID, alg: "RS256" }] };
const sessionToken = await new SignJWT({ authenticated: true })
  .setProtectedHeader({ alg: "HS256" })
  .setExpirationTime("30d")
  .sign(new TextEncoder().encode(process.env.JWT_SECRET));

const silentLog = { info() {}, warn() {}, error() {} };

test.after(() => {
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

async function startSessionAttempt(connectionId?: string) {
  const response = await sendSession({
    action: "start",
    port: 1455,
    ...(connectionId ? { connectionId } : {}),
  });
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

async function seedExpiredChatGptConnection(opts: {
  name: string;
  subject: string;
  clientId: string;
  accessToken: string;
  refreshToken: string;
  idToken?: string;
  email?: string;
}) {
  return db.createProviderConnection({
    provider: "chatgpt",
    authType: "oauth",
    name: opts.name,
    email: opts.email ?? `${opts.subject}@example.com`,
    accessToken: opts.accessToken,
    refreshToken: opts.refreshToken,
    idToken: opts.idToken ?? "old-id-token",
    expiresAt: "2020-01-01T00:00:00.000Z",
    tokenExpiresAt: "2020-01-01T00:00:00.000Z",
    isActive: true,
    testStatus: "active",
    providerSpecificData: {
      issuer: CHATGPT_ISSUER,
      subject: opts.subject,
      clientId: opts.clientId,
      scopes: [CHATGPT_PLAN_SCOPE],
      earliestRefreshAt: null,
      autoFetchModels: true,
    },
  });
}

test("1. explicit reauth via /api/oauth/chatgpt/session (connectionId) wins over in-flight discoverChatGptModels refresh", async (t) => {
  _clearTokenRotationMap();
  _resetCasGuardStats();

  const clientId = "oaiapp_race_explicit";
  const subject = "user-race-explicit";
  const oldConn = await seedExpiredChatGptConnection({
    name: "Race Explicit",
    subject,
    clientId,
    accessToken: "AT_old_explicit",
    refreshToken: "RT_old_explicit",
  });
  const connectionId = String(oldConn.id);
  const genBefore = getConnectionCredentialGeneration(connectionId);

  const refreshStarted = deferred<void>();
  const refreshResponse = deferred<Response>();
  let reauthNonce = "";
  let reauthIdToken = "";
  const reauthScopes = `${CHATGPT_SCOPES} extra.reauth.scope`;

  t.mock.method(globalThis, "fetch", async (input: string | URL, init: RequestInit = {}) => {
    const url = String(input);
    if (url === "https://auth.openai.com/.well-known/jwks.json") return Response.json(jwksBody);
    if (url === CHATGPT_TOKEN_URL) {
      const form = init.body as URLSearchParams;
      if (form.get("grant_type") === "refresh_token") {
        assert.equal(form.get("refresh_token"), "RT_old_explicit");
        refreshStarted.resolve();
        return refreshResponse.promise;
      }
      assert.equal(form.get("grant_type"), "authorization_code");
      reauthIdToken = await signIdToken({
        nonce: reauthNonce,
        aud: clientId,
        sub: subject,
        email: "reauth-explicit@example.com",
      });
      return Response.json({
        access_token: "AT_reauth_explicit",
        refresh_token: "RT_reauth_explicit",
        id_token: reauthIdToken,
        token_type: "Bearer",
        expires_in: 7200,
        scope: reauthScopes,
        earliest_refresh_at: 1_800_000_000,
      });
    }
    if (url === "https://api.openai.com/v1/models") {
      return Response.json({
        models: [{ slug: "gpt-reauth-explicit", display_name: "GPT Reauth", visibility: "list" }],
      });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  });

  // Start Retest/discovery refresh and wait until the upstream refresh fetch is in flight.
  const discoveryPromise = discoverChatGptModels(oldConn);
  await refreshStarted.promise;

  // Complete explicit reauth while the old refresh fetch is STILL pending.
  const attempt = await startSessionAttempt(connectionId);
  reauthNonce = attempt.nonce;
  const reauthRes = await sendSession({
    action: "complete-url",
    state: attempt.state,
    callbackUrl: attempt.callback({ code: "reauth-code-explicit" }),
  });
  assert.equal(reauthRes.status, 200, "reauth must succeed without blocking on pending refresh");
  assert.equal(getConnectionCredentialGeneration(connectionId), genBefore + 1);

  const afterReauth = await db.getProviderConnectionById(connectionId);
  const reauthExpiresAt = afterReauth.expiresAt;

  // Now resolve the stale refresh with old rotated tokens and let discovery settle.
  refreshResponse.resolve(
    Response.json({
      access_token: "AT_old_rotated_explicit",
      refresh_token: "RT_old_rotated_explicit",
      id_token: "stale-rotated-id-token",
      expires_in: 1200,
      scope: CHATGPT_PLAN_SCOPE,
    })
  );
  await discoveryPromise;

  const finalRow = await db.getProviderConnectionById(connectionId);
  assert.equal(finalRow.accessToken, "AT_reauth_explicit");
  assert.equal(finalRow.refreshToken, "RT_reauth_explicit");
  assert.equal(finalRow.idToken, reauthIdToken);
  assert.equal(finalRow.expiresAt, reauthExpiresAt);
  assert.deepEqual(finalRow.providerSpecificData.scopes, reauthScopes.split(" "));
});

test("2. implicit reauth upsert (fresh connect without connectionId) wins over in-flight discoverChatGptModels refresh", async (t) => {
  _clearTokenRotationMap();
  _resetCasGuardStats();

  const clientId = "oaiapp_race_implicit";
  const subject = "user-race-implicit";
  const oldConn = await seedExpiredChatGptConnection({
    name: "Race Implicit",
    subject,
    clientId,
    accessToken: "AT_old_implicit",
    refreshToken: "RT_old_implicit",
  });
  const connectionId = String(oldConn.id);

  const refreshStarted = deferred<void>();
  const refreshResponse = deferred<Response>();
  let reauthNonce = "";

  t.mock.method(globalThis, "fetch", async (input: string | URL, init: RequestInit = {}) => {
    const url = String(input);
    if (url === "https://auth.openai.com/.well-known/jwks.json") return Response.json(jwksBody);
    if (url === CHATGPT_TOKEN_URL) {
      const form = init.body as URLSearchParams;
      if (form.get("grant_type") === "refresh_token") {
        assert.equal(form.get("refresh_token"), "RT_old_implicit");
        refreshStarted.resolve();
        return refreshResponse.promise;
      }
      return Response.json({
        access_token: "AT_reauth_implicit",
        refresh_token: "RT_reauth_implicit",
        id_token: await signIdToken({
          nonce: reauthNonce,
          aud: clientId,
          sub: subject,
          email: "reauth-implicit@example.com",
        }),
        token_type: "Bearer",
        expires_in: 3600,
        scope: CHATGPT_SCOPES,
      });
    }
    if (url === "https://api.openai.com/v1/models") {
      return Response.json({
        models: [{ slug: "gpt-reauth-implicit", visibility: "list" }],
      });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  });

  const discoveryPromise = discoverChatGptModels(oldConn);
  await refreshStarted.promise;

  // Fresh connect without connectionId matching the same (issuer, subject, clientId).
  const attempt = await startSessionAttempt();
  reauthNonce = attempt.nonce;
  const reauthRes = await sendSession({
    action: "complete-url",
    state: attempt.state,
    callbackUrl: attempt.callback({ code: "reauth-code-implicit", client_id: clientId }),
  });
  assert.equal(reauthRes.status, 200);

  refreshResponse.resolve(
    Response.json({
      access_token: "AT_old_rotated_implicit",
      refresh_token: "RT_old_rotated_implicit",
      expires_in: 1200,
      scope: CHATGPT_PLAN_SCOPE,
    })
  );
  await discoveryPromise;

  const finalRow = await db.getProviderConnectionById(connectionId);
  assert.equal(finalRow.accessToken, "AT_reauth_implicit");
  assert.equal(finalRow.refreshToken, "RT_reauth_implicit");
});

test("3. reauth invalidates rotation map and evicts superseded mutex entry without breaking new refreshes", async (t) => {
  _clearTokenRotationMap();
  _resetCasGuardStats();

  const clientId = "oaiapp_race_rot_mutex";
  const subject = "user-race-rot-mutex";
  const conn = await seedExpiredChatGptConnection({
    name: "Race Rotation And Mutex",
    subject,
    clientId,
    accessToken: "AT_0",
    refreshToken: "RT_0",
  });
  const connectionId = String(conn.id);

  // Part A: Populate tokenRotationMap with RT_0 -> RT_1, then reauth to (AT_reauth, RT_reauth).
  t.mock.method(globalThis, "fetch", async (input: string | URL, init: RequestInit = {}) => {
    const url = String(input);
    if (url === CHATGPT_TOKEN_URL) {
      const form = init.body as URLSearchParams;
      assert.equal(form.get("refresh_token"), "RT_0");
      return Response.json({
        access_token: "AT_1",
        refresh_token: "RT_1",
        expires_in: 3600,
        scope: CHATGPT_SCOPES,
      });
    }
    throw new Error(`Unexpected fetch in Part A: ${url}`);
  });

  const firstRotated = await getAccessToken(
    "chatgpt",
    { ...conn, connectionId },
    silentLog,
    null,
    async (res: Record<string, unknown>) => {
      await db.updateProviderConnection(connectionId, res);
    }
  );
  assert.equal(firstRotated.refreshToken, "RT_1");

  // Reauthorize via runWithConnectionCredentialWrite -> invalidates RT_0 -> RT_1 in rotation map.
  const futureExpiry = new Date(Date.now() + 3_600_000).toISOString();
  await runWithConnectionCredentialWrite(connectionId, async () => {
    await db.updateProviderConnection(connectionId, {
      accessToken: "AT_reauth_partA",
      refreshToken: "RT_reauth_partA",
      expiresAt: futureExpiry,
      tokenExpiresAt: futureExpiry,
    });
  });

  const persistedPayloads: Record<string, unknown>[] = [];
  const staleCallerResult = await getAccessToken(
    "chatgpt",
    {
      connectionId,
      accessToken: "AT_0",
      refreshToken: "RT_0",
      expiresAt: "2020-01-01T00:00:00.000Z",
      providerSpecificData: conn.providerSpecificData,
    },
    silentLog,
    null,
    async (res: Record<string, unknown>) => {
      persistedPayloads.push(res);
      await db.updateProviderConnection(connectionId, res);
    }
  );
  assert.equal(staleCallerResult.accessToken, "AT_reauth_partA");
  assert.equal(staleCallerResult.refreshToken, "RT_reauth_partA");
  assert.ok(
    persistedPayloads.every((p) => p.refreshToken !== "RT_1"),
    "stale RT_1 from rotation map must never be persisted"
  );
  const afterPartA = await db.getProviderConnectionById(connectionId);
  assert.equal(afterPartA.accessToken, "AT_reauth_partA");
  assert.equal(afterPartA.refreshToken, "RT_reauth_partA");

  // Part B: Mutex eviction — a post-reauth refresh does NOT join the stale pre-reauth promise,
  // and when the stale promise finishes its finally() does NOT delete the new mutex entry.
  await db.updateProviderConnection(connectionId, {
    accessToken: "AT_pre_evict",
    refreshToken: "RT_pre_evict",
    expiresAt: "2020-01-01T00:00:00.000Z",
    tokenExpiresAt: "2020-01-01T00:00:00.000Z",
  });

  const oldFetchStarted = deferred<void>();
  const oldFetchResponse = deferred<Response>();
  const newFetchStarted = deferred<void>();
  const newFetchResponse = deferred<Response>();
  const seenRefreshTokens: string[] = [];

  t.mock.method(globalThis, "fetch", async (input: string | URL, init: RequestInit = {}) => {
    const url = String(input);
    if (url === CHATGPT_TOKEN_URL) {
      const form = init.body as URLSearchParams;
      const rt = form.get("refresh_token")!;
      seenRefreshTokens.push(rt);
      if (rt === "RT_pre_evict") {
        oldFetchStarted.resolve();
        return oldFetchResponse.promise;
      }
      if (rt === "RT_post_reauth_exp") {
        newFetchStarted.resolve();
        return newFetchResponse.promise;
      }
    }
    throw new Error(`Unexpected fetch in Part B: ${url}`);
  });

  let oldPersistCalled = false;
  const oldRefreshPromise = getAccessToken(
    "chatgpt",
    {
      connectionId,
      accessToken: "AT_pre_evict",
      refreshToken: "RT_pre_evict",
      expiresAt: "2020-01-01T00:00:00.000Z",
      providerSpecificData: conn.providerSpecificData,
    },
    silentLog,
    null,
    async () => {
      oldPersistCalled = true;
    }
  );
  await oldFetchStarted.promise;
  assert.ok(getConnectionRefreshMutexStatus()[connectionId], "pre-reauth mutex entry active");

  // Reauth evicts the superseded mutex entry while oldRefreshPromise is still pending.
  await runWithConnectionCredentialWrite(connectionId, async () => {
    await db.updateProviderConnection(connectionId, {
      accessToken: "AT_post_reauth_exp",
      refreshToken: "RT_post_reauth_exp",
      expiresAt: "2020-01-01T00:00:00.000Z",
      tokenExpiresAt: "2020-01-01T00:00:00.000Z",
    });
  });
  assert.equal(
    getConnectionRefreshMutexStatus()[connectionId],
    undefined,
    "reauth must evict superseded mutex entry"
  );

  // Start a fresh post-reauth refresh; it must NOT join oldRefreshPromise.
  let newPersistCalled = false;
  const newRefreshPromise = getAccessToken(
    "chatgpt",
    {
      connectionId,
      accessToken: "AT_post_reauth_exp",
      refreshToken: "RT_post_reauth_exp",
      expiresAt: "2020-01-01T00:00:00.000Z",
      providerSpecificData: conn.providerSpecificData,
    },
    silentLog,
    null,
    async (res: Record<string, unknown>) => {
      newPersistCalled = true;
      await db.updateProviderConnection(connectionId, res);
    }
  );
  await newFetchStarted.promise;
  assert.deepEqual(seenRefreshTokens, ["RT_pre_evict", "RT_post_reauth_exp"]);
  assert.ok(getConnectionRefreshMutexStatus()[connectionId], "new mutex entry must be active");

  // Finish the old stale refresh; its finally() must NOT remove the new mutex entry.
  oldFetchResponse.resolve(
    Response.json({
      access_token: "AT_pre_evict_rotated",
      refresh_token: "RT_pre_evict_rotated",
      expires_in: 3600,
      scope: CHATGPT_SCOPES,
    })
  );
  await oldRefreshPromise;
  assert.equal(oldPersistCalled, false, "superseded refresh must skip onPersist");
  assert.ok(
    getConnectionRefreshMutexStatus()[connectionId],
    "old refresh finally() must not delete the newer mutex entry"
  );

  // A concurrent caller arriving now must join newRefreshPromise rather than starting a 3rd fetch.
  const waiterPromise = getAccessToken(
    "chatgpt",
    {
      connectionId,
      accessToken: "AT_post_reauth_exp",
      refreshToken: "RT_post_reauth_exp",
      expiresAt: "2020-01-01T00:00:00.000Z",
      providerSpecificData: conn.providerSpecificData,
    },
    silentLog,
    null
  );
  assert.equal(getConnectionRefreshMutexStatus()[connectionId]?.waiters, 1);

  newFetchResponse.resolve(
    Response.json({
      access_token: "AT_post_reauth_rotated",
      refresh_token: "RT_post_reauth_rotated",
      expires_in: 3600,
      scope: CHATGPT_SCOPES,
    })
  );
  const [newRes, waiterRes] = await Promise.all([newRefreshPromise, waiterPromise]);
  assert.equal(newPersistCalled, true);
  assert.equal(newRes.refreshToken, "RT_post_reauth_rotated");
  assert.equal(waiterRes.refreshToken, "RT_post_reauth_rotated");
  assert.equal(seenRefreshTokens.length, 2, "waiter must share newRefreshPromise");
  assert.equal(getConnectionRefreshMutexStatus()[connectionId], undefined);
  const finalRow = await db.getProviderConnectionById(connectionId);
  assert.equal(finalRow.accessToken, "AT_post_reauth_rotated");
  assert.equal(finalRow.refreshToken, "RT_post_reauth_rotated");
});

test("4. POST /api/providers/[id]/refresh concurrent with reauth does not overwrite via !persistedCredentials fallback or mark invalid", async (t) => {
  _clearTokenRotationMap();
  _resetCasGuardStats();

  const clientId = "oaiapp_race_manual";
  const subject = "user-race-manual";
  const oldConn = await seedExpiredChatGptConnection({
    name: "Race Manual Refresh",
    subject,
    clientId,
    accessToken: "AT_old_manual",
    refreshToken: "RT_old_manual",
  });
  const connectionId = String(oldConn.id);

  // Subcase 4a: stale manual refresh resolves with old rotated tokens after reauth.
  const refreshStarted = deferred<void>();
  const refreshResponse = deferred<Response>();
  let reauthNonce = "";

  t.mock.method(globalThis, "fetch", async (input: string | URL, init: RequestInit = {}) => {
    const url = String(input);
    if (url === "https://auth.openai.com/.well-known/jwks.json") return Response.json(jwksBody);
    if (url === CHATGPT_TOKEN_URL) {
      const form = init.body as URLSearchParams;
      if (form.get("grant_type") === "refresh_token") {
        refreshStarted.resolve();
        return refreshResponse.promise;
      }
      return Response.json({
        access_token: "AT_reauth_manual",
        refresh_token: "RT_reauth_manual",
        id_token: await signIdToken({
          nonce: reauthNonce,
          aud: clientId,
          sub: subject,
          email: "reauth-manual@example.com",
        }),
        token_type: "Bearer",
        expires_in: 3600,
        scope: CHATGPT_SCOPES,
      });
    }
    if (url === "https://api.openai.com/v1/models") {
      return Response.json({ models: [{ slug: "gpt-manual-race", visibility: "list" }] });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  });

  const manualRefreshPromise = manualRefreshPost(
    new Request(`${ORIGIN}/api/providers/${connectionId}/refresh`, { method: "POST" }),
    { params: Promise.resolve({ id: connectionId }) }
  );
  await refreshStarted.promise;

  const attempt = await startSessionAttempt(connectionId);
  reauthNonce = attempt.nonce;
  const reauthRes = await sendSession({
    action: "complete-url",
    state: attempt.state,
    callbackUrl: attempt.callback({ code: "reauth-code-manual" }),
  });
  assert.equal(reauthRes.status, 200);

  refreshResponse.resolve(
    Response.json({
      access_token: "AT_old_rotated_manual",
      refresh_token: "RT_old_rotated_manual",
      expires_in: 1200,
      scope: CHATGPT_PLAN_SCOPE,
    })
  );
  const manualRes = await manualRefreshPromise;
  assert.equal(manualRes.status, 200);

  const afterSuccessRace = await db.getProviderConnectionById(connectionId);
  assert.equal(afterSuccessRace.accessToken, "AT_reauth_manual");
  assert.equal(afterSuccessRace.refreshToken, "RT_reauth_manual");
  assert.equal(afterSuccessRace.testStatus, "active");

  // Subcase 4b: stale manual refresh fails with unrecoverable invalid_grant after reauth.
  await db.updateProviderConnection(connectionId, {
    accessToken: "AT_old_manual_err",
    refreshToken: "RT_old_manual_err",
    expiresAt: "2020-01-01T00:00:00.000Z",
    tokenExpiresAt: "2020-01-01T00:00:00.000Z",
  });
  const errRefreshStarted = deferred<void>();
  const errRefreshResponse = deferred<Response>();

  t.mock.method(globalThis, "fetch", async (input: string | URL, init: RequestInit = {}) => {
    const url = String(input);
    if (url === "https://auth.openai.com/.well-known/jwks.json") return Response.json(jwksBody);
    if (url === CHATGPT_TOKEN_URL) {
      const form = init.body as URLSearchParams;
      if (form.get("grant_type") === "refresh_token") {
        errRefreshStarted.resolve();
        return errRefreshResponse.promise;
      }
      return Response.json({
        access_token: "AT_reauth_manual_2",
        refresh_token: "RT_reauth_manual_2",
        id_token: await signIdToken({
          nonce: reauthNonce,
          aud: clientId,
          sub: subject,
          email: "reauth-manual@example.com",
        }),
        token_type: "Bearer",
        expires_in: 3600,
        scope: CHATGPT_SCOPES,
      });
    }
    if (url === "https://api.openai.com/v1/models") {
      return Response.json({ models: [{ slug: "gpt-manual-race", visibility: "list" }] });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  });

  const errManualPromise = manualRefreshPost(
    new Request(`${ORIGIN}/api/providers/${connectionId}/refresh`, { method: "POST" }),
    { params: Promise.resolve({ id: connectionId }) }
  );
  await errRefreshStarted.promise;

  const attempt2 = await startSessionAttempt(connectionId);
  reauthNonce = attempt2.nonce;
  const reauthRes2 = await sendSession({
    action: "complete-url",
    state: attempt2.state,
    callbackUrl: attempt2.callback({ code: "reauth-code-manual-2" }),
  });
  assert.equal(reauthRes2.status, 200);

  errRefreshResponse.resolve(Response.json({ error: "invalid_grant" }, { status: 400 }));
  const errManualRes = await errManualPromise;
  assert.equal(errManualRes.status, 401);

  const afterErrRace = await db.getProviderConnectionById(connectionId);
  assert.equal(afterErrRace.accessToken, "AT_reauth_manual_2");
  assert.equal(afterErrRace.refreshToken, "RT_reauth_manual_2");
  assert.equal(
    afterErrRace.testStatus,
    "active",
    "stale unrecoverable error must not mark freshly reauthorized connection invalid"
  );
  assert.equal(afterErrRace.lastError ?? null, null);
});

test("5. external/cross-process DB write triggers CAS guard in discoverChatGptModels", async (t) => {
  _clearTokenRotationMap();
  _resetCasGuardStats();

  const clientId = "oaiapp_race_cas";
  const subject = "user-race-cas";
  const oldConn = await seedExpiredChatGptConnection({
    name: "Race External CAS",
    subject,
    clientId,
    accessToken: "AT_old_cas",
    refreshToken: "RT_old_cas",
  });
  const connectionId = String(oldConn.id);

  const refreshStarted = deferred<void>();
  const refreshResponse = deferred<Response>();

  t.mock.method(globalThis, "fetch", async (input: string | URL, init: RequestInit = {}) => {
    const url = String(input);
    if (url === CHATGPT_TOKEN_URL) {
      const form = init.body as URLSearchParams;
      assert.equal(form.get("grant_type"), "refresh_token");
      assert.equal(form.get("refresh_token"), "RT_old_cas");
      refreshStarted.resolve();
      return refreshResponse.promise;
    }
    if (url === "https://api.openai.com/v1/models") {
      return Response.json({ models: [{ slug: "gpt-cas", visibility: "list" }] });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  });

  const discoveryPromise = discoverChatGptModels(oldConn);
  await refreshStarted.promise;

  // Simulate a sibling process or direct DB write bypassing runWithConnectionCredentialWrite.
  const extExpiry = new Date(Date.now() + 7_200_000).toISOString();
  await db.updateProviderConnection(connectionId, {
    accessToken: "AT_ext",
    refreshToken: "RT_ext",
    expiresAt: extExpiry,
    tokenExpiresAt: extExpiry,
  });

  refreshResponse.resolve(
    Response.json({
      access_token: "AT_old_rotated_cas",
      refresh_token: "RT_old_rotated_cas",
      expires_in: 1200,
      scope: CHATGPT_PLAN_SCOPE,
    })
  );
  await discoveryPromise;

  assert.ok(
    getCasGuardStats().skipped >= 1,
    "CAS guard must skip persist when DB refreshToken moved past expected"
  );
  const finalRow = await db.getProviderConnectionById(connectionId);
  assert.equal(finalRow.accessToken, "AT_ext");
  assert.equal(finalRow.refreshToken, "RT_ext");
  assert.equal(finalRow.expiresAt, extExpiry);
});

test("6. tokenHealthCheck.checkConnection and chatCore reactive refresh serialize supersession checks against concurrent reauth", async (t) => {
  _clearTokenRotationMap();
  _resetCasGuardStats();

  const clientId = "oaiapp_race_hc";
  const subject = "user-race-hc";
  const oldConn = await seedExpiredChatGptConnection({
    name: "Race Health Check",
    subject,
    clientId,
    accessToken: "AT_old_hc",
    refreshToken: "RT_old_hc",
  });
  const connectionId = String(oldConn.id);

  const mockRaceFetch = (opts: {
    refreshStarted: ReturnType<typeof deferred<void>>;
    refreshResponse: ReturnType<typeof deferred<Response>>;
    getNonce: () => string;
    reauthAccessToken: string;
    reauthRefreshToken: string;
  }) =>
    t.mock.method(globalThis, "fetch", async (input: string | URL, init: RequestInit = {}) => {
      const url = String(input);
      if (url === "https://auth.openai.com/.well-known/jwks.json") return Response.json(jwksBody);
      if (url === CHATGPT_TOKEN_URL) {
        const form = init.body as URLSearchParams;
        if (form.get("grant_type") === "refresh_token") {
          opts.refreshStarted.resolve();
          return opts.refreshResponse.promise;
        }
        return Response.json({
          access_token: opts.reauthAccessToken,
          refresh_token: opts.reauthRefreshToken,
          id_token: await signIdToken({
            nonce: opts.getNonce(),
            aud: clientId,
            sub: subject,
            email: "reauth-hc@example.com",
          }),
          token_type: "Bearer",
          expires_in: 3600,
          scope: CHATGPT_SCOPES,
        });
      }
      if (url === "https://api.openai.com/v1/models") {
        return Response.json({ models: [{ slug: "gpt-hc-race", visibility: "list" }] });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

  // Subcase 6a: checkConnection stale rotated-token success after concurrent reauth.
  const refreshStarted = deferred<void>();
  const refreshResponse = deferred<Response>();
  let reauthNonce = "";
  mockRaceFetch({
    refreshStarted,
    refreshResponse,
    getNonce: () => reauthNonce,
    reauthAccessToken: "AT_reauth_hc",
    reauthRefreshToken: "RT_reauth_hc",
  });

  const hcPromise = checkConnection(oldConn);
  await refreshStarted.promise;

  const attempt1 = await startSessionAttempt(connectionId);
  reauthNonce = attempt1.nonce;
  const reauthRes1 = await sendSession({
    action: "complete-url",
    state: attempt1.state,
    callbackUrl: attempt1.callback({ code: "reauth-code-hc-1" }),
  });
  assert.equal(reauthRes1.status, 200);

  refreshResponse.resolve(
    Response.json({
      access_token: "AT_old_rotated_hc",
      refresh_token: "RT_old_rotated_hc",
      expires_in: 1200,
      scope: CHATGPT_PLAN_SCOPE,
    })
  );
  await hcPromise;

  const afterSuccess = await db.getProviderConnectionById(connectionId);
  assert.equal(afterSuccess.accessToken, "AT_reauth_hc");
  assert.equal(afterSuccess.refreshToken, "RT_reauth_hc");
  assert.equal(afterSuccess.testStatus, "active");
  assert.equal(afterSuccess.isActive, true);

  // Subcase 6b: checkConnection stale unrecoverable invalid_grant after concurrent reauth.
  await db.updateProviderConnection(connectionId, {
    accessToken: "AT_old_hc_err",
    refreshToken: "RT_old_hc_err",
    expiresAt: "2020-01-01T00:00:00.000Z",
    tokenExpiresAt: "2020-01-01T00:00:00.000Z",
    lastError: null,
    errorCode: null,
  });
  const staleErrConn = await db.getProviderConnectionById(connectionId);

  const errStarted = deferred<void>();
  const errResponse = deferred<Response>();
  mockRaceFetch({
    refreshStarted: errStarted,
    refreshResponse: errResponse,
    getNonce: () => reauthNonce,
    reauthAccessToken: "AT_reauth_hc_2",
    reauthRefreshToken: "RT_reauth_hc_2",
  });

  const hcErrPromise = checkConnection(staleErrConn);
  await errStarted.promise;

  const attempt2 = await startSessionAttempt(connectionId);
  reauthNonce = attempt2.nonce;
  const reauthRes2 = await sendSession({
    action: "complete-url",
    state: attempt2.state,
    callbackUrl: attempt2.callback({ code: "reauth-code-hc-2" }),
  });
  assert.equal(reauthRes2.status, 200);

  errResponse.resolve(Response.json({ error: "invalid_grant" }, { status: 400 }));
  await hcErrPromise;

  const afterErr = await db.getProviderConnectionById(connectionId);
  assert.equal(afterErr.accessToken, "AT_reauth_hc_2");
  assert.equal(afterErr.refreshToken, "RT_reauth_hc_2");
  assert.equal(afterErr.testStatus, "active");
  assert.equal(afterErr.isActive, true);
  assert.equal(afterErr.lastError ?? null, null);

  // Subcase 6c: chatCore.ts contract + serialized fallback guard verification.
  const chatCorePath = resolve(
    dirname(fileURLToPath(import.meta.url)),
    "../../open-sse/handlers/chatCore.ts"
  );
  const chatCoreSrc = readFileSync(chatCorePath, "utf8");
  assert.match(
    chatCoreSrc,
    /import\s*\{[^}]*getConnectionCredentialGeneration[^}]*runSerializedConnectionWrite[^}]*\}\s*from\s*"\.\.\/services\/tokenRefresh\.ts"/s
  );
  const fallbackIdx = chatCoreSrc.indexOf("if (!persistFnRan)");
  assert.ok(fallbackIdx >= 0, "chatCore.ts must keep !persistFnRan fallback");
  const fallbackSlice = chatCoreSrc.slice(fallbackIdx, fallbackIdx + 1200);
  assert.match(fallbackSlice, /runSerializedConnectionWrite\(casConnectionId/);
  assert.match(
    fallbackSlice,
    /getConnectionCredentialGeneration\(casConnectionId\)\s*!==\s*startGen/
  );
  assert.match(fallbackSlice, /wasRefreshTokenRotated\(/);

  const unrecoverableIdx = chatCoreSrc.indexOf(
    "if (isUnrecoverableRefreshError(newCredentials) && onCredentialsRefreshed)"
  );
  assert.ok(unrecoverableIdx >= 0, "chatCore.ts must keep unrecoverable refresh deactivation path");
  const unrecoverableSlice = chatCoreSrc.slice(unrecoverableIdx, unrecoverableIdx + 2600);
  assert.match(unrecoverableSlice, /runSerializedConnectionWrite\(unrecoverableConnectionId/);
  assert.match(
    unrecoverableSlice,
    /getConnectionCredentialGeneration\(unrecoverableConnectionId\)\s*!==\s*startGen/
  );
  assert.match(unrecoverableSlice, /wasRefreshTokenRotated\(/);

  // Direct runtime proof that serialized fallback skips DB overwrite when generation advanced.
  let persistFnRan = false;
  let fallbackWrote = false;
  const startGen = getConnectionCredentialGeneration(connectionId);
  await runWithCasGuard(
    { expectedRefreshToken: "RT_reauth_hc_2", reread: async () => "RT_reauth_hc_2" },
    () =>
      runWithOnPersist(
        async () => {
          persistFnRan = true;
        },
        async () => {
          await runWithConnectionCredentialWrite(connectionId, async () => {});
        }
      )
  );
  assert.equal(persistFnRan, false);
  await runSerializedConnectionWrite(connectionId, async () => {
    if (getConnectionCredentialGeneration(connectionId) === startGen) {
      fallbackWrote = true;
    }
  });
  assert.equal(
    fallbackWrote,
    false,
    "serialized fallback must skip write once generation advances"
  );
});
