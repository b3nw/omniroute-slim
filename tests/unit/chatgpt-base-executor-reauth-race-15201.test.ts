/**
 * #15201 — regression tests proving getAccessToken explicitly surfaces superseded
 * refresh results and BaseExecutor.execute / ChatGptExecutor.execute never call
 * onCredentialsRefreshed or overwrite freshly reauthorized DB credentials via the
 * !proactivePersistRan fallback.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateKeyPair, exportJWK, SignJWT } from "jose";

const dataDir = mkdtempSync(join(tmpdir(), "omniroute-base-exec-reauth-race-"));
process.env.DATA_DIR = dataDir;
process.env.STORAGE_ENCRYPTION_KEY = "base-exec-reauth-race-test-only-key";
process.env.JWT_SECRET = "base-exec-reauth-race-test-only-jwt";

const { POST: sessionPost } = await import("../../src/app/api/oauth/chatgpt/session/route.ts");
const { CHATGPT_ISSUER, CHATGPT_PLAN_SCOPE, CHATGPT_SCOPES, CHATGPT_TOKEN_URL } =
  await import("../../open-sse/config/chatgpt.ts");
const { PROVIDERS } = await import("../../open-sse/config/constants.ts");
const { BaseExecutor } = await import("../../open-sse/executors/base.ts");
import type { ExecutorLog } from "../../open-sse/executors/base.ts";
const { ChatGptExecutor } = await import("../../open-sse/executors/chatgpt.ts");
const {
  getAccessToken,
  isSupersededRefreshResult,
  runWithCasGuard,
  runWithConnectionCredentialWrite,
  _clearTokenRotationMap,
  _resetCasGuardStats,
} = await import("../../open-sse/services/tokenRefresh.ts");
const { updateProviderCredentials } = await import("../../src/sse/services/tokenRefresh.ts");
const db = await import("../../src/lib/db/providers.ts");
const core = await import("../../src/lib/db/core.ts");

const ORIGIN = "https://router.example";
const KID = "base-exec-reauth-key";
const { privateKey, publicKey } = await generateKeyPair("RS256");
const jwksBody = { keys: [{ ...(await exportJWK(publicKey)), kid: KID, alg: "RS256" }] };
const sessionToken = await new SignJWT({ authenticated: true })
  .setProtectedHeader({ alg: "HS256" })
  .setExpirationTime("30d")
  .sign(new TextEncoder().encode(process.env.JWT_SECRET));

const silentLog = { info() {}, warn() {}, error() {}, debug() {} };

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
};

function psdOf(row: { providerSpecificData?: unknown } | null | undefined): PsdShape {
  return (row?.providerSpecificData ?? {}) as PsdShape;
}

async function seedExpiredChatGptConnection(opts: {
  name: string;
  subject: string;
  clientId: string;
  accessToken: string;
  refreshToken: string;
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

class ChatGptBaseRefreshTestExecutor extends BaseExecutor {
  constructor() {
    super("chatgpt", PROVIDERS.chatgpt);
  }
  buildUrl() {
    return "https://api.openai.com/v1/responses";
  }
  buildHeaders(credentials: Record<string, unknown>) {
    return {
      "Content-Type": "application/json",
      Authorization: `Bearer ${credentials.accessToken}`,
    };
  }
  async refreshCredentials(credentials: Record<string, unknown>, log: ExecutorLog | null) {
    return getAccessToken("chatgpt", credentials, log);
  }
}

class NonGetAccessTokenTestExecutor extends BaseExecutor {
  private readonly doRefresh: (
    creds: Record<string, unknown>
  ) => Promise<Record<string, unknown> | null>;
  constructor(
    doRefresh: (creds: Record<string, unknown>) => Promise<Record<string, unknown> | null>
  ) {
    super("chatgpt", PROVIDERS.chatgpt);
    this.doRefresh = doRefresh;
  }
  buildUrl() {
    return "https://api.openai.com/v1/responses";
  }
  buildHeaders(credentials: Record<string, unknown>) {
    return {
      "Content-Type": "application/json",
      Authorization: `Bearer ${credentials.accessToken}`,
    };
  }
  async refreshCredentials(credentials: Record<string, unknown>) {
    return this.doRefresh(credentials);
  }
}

test("1. getAccessToken explicitly marks superseded results (generation & CAS) without polluting spread objects", async (t) => {
  _clearTokenRotationMap();
  _resetCasGuardStats();

  const conn = await seedExpiredChatGptConnection({
    name: "Superseded Marker",
    subject: "user-marker",
    clientId: "oaiapp_marker",
    accessToken: "AT_marker_old",
    refreshToken: "RT_marker_old",
  });
  const connectionId = String(conn.id);

  // 1a. Concurrent generation bump during in-flight refresh (with onPersist)
  const started1 = deferred<void>();
  const response1 = deferred<Response>();
  t.mock.method(globalThis, "fetch", async (input: string | URL) => {
    if (String(input) === CHATGPT_TOKEN_URL) {
      started1.resolve();
      return response1.promise;
    }
    throw new Error(`Unexpected fetch: ${input}`);
  });

  let onPersistCalls = 0;
  const p1 = getAccessToken("chatgpt", { ...conn, connectionId }, silentLog, null, async () => {
    onPersistCalls++;
  });
  await started1.promise;

  await runWithConnectionCredentialWrite(connectionId, async () => {
    await db.updateProviderConnection(connectionId, {
      accessToken: "AT_marker_reauth",
      refreshToken: "RT_marker_reauth",
      expiresAt: new Date(Date.now() + 7_200_000).toISOString(),
    });
  });

  response1.resolve(
    Response.json({
      access_token: "AT_marker_stale_rot",
      refresh_token: "RT_marker_stale_rot",
      expires_in: 3600,
    })
  );
  const res1 = await p1;
  assert.equal(onPersistCalls, 0);
  assert.equal(isSupersededRefreshResult(res1), true);
  assert.equal(res1.superseded, true);
  assert.equal(({ ...res1 } as Record<string, unknown>).superseded, undefined);

  // 1b. CAS mismatch without generation bump (without onPersist)
  const started2 = deferred<void>();
  const response2 = deferred<Response>();
  t.mock.method(globalThis, "fetch", async (input: string | URL) => {
    if (String(input) === CHATGPT_TOKEN_URL) {
      started2.resolve();
      return response2.promise;
    }
    throw new Error(`Unexpected fetch: ${input}`);
  });

  const p2 = runWithCasGuard(
    {
      expectedRefreshToken: "RT_marker_reauth",
      reread: async () => "RT_marker_cas_external",
    },
    () =>
      getAccessToken(
        "chatgpt",
        {
          connectionId,
          accessToken: "AT_marker_reauth",
          refreshToken: "RT_marker_reauth",
          expiresAt: "2020-01-01T00:00:00.000Z",
          providerSpecificData: conn.providerSpecificData,
        },
        silentLog
      )
  );
  await started2.promise;
  response2.resolve(
    Response.json({
      access_token: "AT_marker_stale_cas",
      refresh_token: "RT_marker_stale_cas",
      expires_in: 3600,
    })
  );
  const res2 = await p2;
  assert.equal(isSupersededRefreshResult(res2), true);
  assert.equal(res2.superseded, true);
});

test("2. BaseExecutor.execute skips onCredentialsRefreshed when getAccessToken skips proactiveOnPersist after reauth", async (t) => {
  _clearTokenRotationMap();
  _resetCasGuardStats();

  const clientId = "oaiapp_base_exec_race";
  const subject = "user-base-exec-race";
  const oldConn = await seedExpiredChatGptConnection({
    name: "BaseExecutor Race",
    subject,
    clientId,
    accessToken: "AT_base_old",
    refreshToken: "RT_base_old",
  });
  const connectionId = String(oldConn.id);

  const refreshStarted = deferred<void>();
  const refreshResponse = deferred<Response>();
  const seenAuthHeaders: string[] = [];
  let reauthNonce = "";

  t.mock.method(globalThis, "fetch", async (input: string | URL, init: RequestInit = {}) => {
    const url = String(input);
    if (url === "https://auth.openai.com/.well-known/jwks.json") return Response.json(jwksBody);
    if (url === CHATGPT_TOKEN_URL) {
      const form = init.body as URLSearchParams;
      if (form.get("grant_type") === "refresh_token") {
        assert.equal(form.get("refresh_token"), "RT_base_old");
        refreshStarted.resolve();
        return refreshResponse.promise;
      }
      return Response.json({
        access_token: "AT_base_reauth",
        refresh_token: "RT_base_reauth",
        id_token: await signIdToken({
          nonce: reauthNonce,
          aud: clientId,
          sub: subject,
          email: "base-reauth@example.com",
        }),
        token_type: "Bearer",
        expires_in: 7200,
        scope: CHATGPT_SCOPES,
        earliest_refresh_at: 1_880_000_000,
      });
    }
    if (url === "https://api.openai.com/v1/models") {
      return Response.json({ models: [{ slug: "gpt-5", visibility: "list" }] });
    }
    if (url === "https://api.openai.com/v1/responses") {
      seenAuthHeaders.push(new Headers(init.headers).get("authorization") || "");
      return new Response(
        'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_base","status":"completed","output":[]}}\n\n',
        { status: 200, headers: { "content-type": "text/event-stream" } }
      );
    }
    throw new Error(`Unexpected fetch: ${url}`);
  });

  const executor = new ChatGptBaseRefreshTestExecutor();
  const persistedCalls: Array<Record<string, unknown>> = [];

  const execPromise = executor.execute({
    model: "gpt-5",
    stream: true,
    body: { input: "hello" },
    credentials: { ...oldConn, connectionId },
    log: silentLog,
    onCredentialsRefreshed: async (newCreds) => {
      persistedCalls.push(newCreds);
      await updateProviderCredentials(connectionId, newCreds);
    },
  });

  await refreshStarted.promise;

  const attempt = await startSessionAttempt(connectionId);
  reauthNonce = attempt.nonce;
  const reauthRes = await sendSession({
    action: "complete-url",
    state: attempt.state,
    callbackUrl: attempt.callback({ code: "code-base-race" }),
  });
  assert.equal(reauthRes.status, 200);

  refreshResponse.resolve(
    Response.json({
      access_token: "AT_base_stale_rotated",
      refresh_token: "RT_base_stale_rotated",
      expires_in: 3600,
      scope: CHATGPT_PLAN_SCOPE,
    })
  );

  const result = await execPromise;
  const response = result instanceof Response ? result : result.response;
  assert.equal(response.status, 200);
  assert.equal(
    persistedCalls.length,
    0,
    "BaseExecutor.execute must NOT call onCredentialsRefreshed when refresh result was superseded"
  );
  assert.deepEqual(seenAuthHeaders, ["Bearer AT_base_reauth"]);

  const finalRow = await db.getProviderConnectionById(connectionId);
  assert.equal(finalRow.accessToken, "AT_base_reauth");
  assert.equal(finalRow.refreshToken, "RT_base_reauth");
  assert.equal(psdOf(finalRow).earliestRefreshAt, 1_880_000_000);
});

test("3. ChatGptExecutor -> BaseExecutor two-stage refresh (expires_in <= 60s) skips fallback persist after reauth", async (t) => {
  _clearTokenRotationMap();
  _resetCasGuardStats();

  const clientId = "oaiapp_cgpt_base_2stage";
  const subject = "user-cgpt-base-2stage";
  const oldConn = await seedExpiredChatGptConnection({
    name: "ChatGpt Two-Stage Race",
    subject,
    clientId,
    accessToken: "AT_2s_0",
    refreshToken: "RT_2s_0",
  });
  const connectionId = String(oldConn.id);

  const stage2Started = deferred<void>();
  const stage2Response = deferred<Response>();
  const seenAuthHeaders: string[] = [];
  let reauthNonce = "";

  t.mock.method(globalThis, "fetch", async (input: string | URL, init: RequestInit = {}) => {
    const url = String(input);
    if (url === "https://auth.openai.com/.well-known/jwks.json") return Response.json(jwksBody);
    if (url === CHATGPT_TOKEN_URL) {
      const form = init.body as URLSearchParams;
      if (form.get("grant_type") === "refresh_token") {
        const rt = form.get("refresh_token");
        if (rt === "RT_2s_0") {
          // Stage 1 (ChatGptExecutor preflight): returns expires_in=30 (< REFRESH_LEAD_MS.chatgpt=60s),
          // so super.execute (BaseExecutor.execute) triggers its own needsRefresh!
          return Response.json({
            access_token: "AT_2s_1",
            refresh_token: "RT_2s_1",
            expires_in: 30,
            scope: CHATGPT_PLAN_SCOPE,
          });
        }
        if (rt === "RT_2s_1") {
          // Stage 2 (BaseExecutor.execute): hang while reauth completes!
          stage2Started.resolve();
          return stage2Response.promise;
        }
        throw new Error(`Unexpected refresh_token: ${rt}`);
      }
      return Response.json({
        access_token: "AT_2s_reauth",
        refresh_token: "RT_2s_reauth",
        id_token: await signIdToken({
          nonce: reauthNonce,
          aud: clientId,
          sub: subject,
          email: "2stage-reauth@example.com",
        }),
        token_type: "Bearer",
        expires_in: 7200,
        scope: CHATGPT_SCOPES,
        earliest_refresh_at: 1_890_000_000,
      });
    }
    if (url === "https://api.openai.com/v1/models") {
      return Response.json({ models: [{ slug: "gpt-5", visibility: "list" }] });
    }
    if (url === "https://api.openai.com/v1/responses") {
      seenAuthHeaders.push(new Headers(init.headers).get("authorization") || "");
      return new Response(
        'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_2s","status":"completed","output":[]}}\n\n',
        { status: 200, headers: { "content-type": "text/event-stream" } }
      );
    }
    throw new Error(`Unexpected fetch: ${url}`);
  });

  const executor = new ChatGptExecutor();
  const persistedTokens: string[] = [];

  const execPromise = executor.execute({
    model: "gpt-5",
    stream: true,
    body: { input: "hello" },
    credentials: { ...oldConn, connectionId },
    log: silentLog,
    onCredentialsRefreshed: async (newCreds) => {
      if (typeof newCreds.refreshToken === "string") {
        persistedTokens.push(newCreds.refreshToken);
      }
      await updateProviderCredentials(connectionId, newCreds);
    },
  });

  await stage2Started.promise;

  // Reauthorize while Stage 2 refresh inside BaseExecutor.execute is in flight.
  const attempt = await startSessionAttempt(connectionId);
  reauthNonce = attempt.nonce;
  const reauthRes = await sendSession({
    action: "complete-url",
    state: attempt.state,
    callbackUrl: attempt.callback({ code: "code-2s-race" }),
  });
  assert.equal(reauthRes.status, 200);

  stage2Response.resolve(
    Response.json({
      access_token: "AT_2s_stale_from_base",
      refresh_token: "RT_2s_stale_from_base",
      expires_in: 1200,
      scope: CHATGPT_PLAN_SCOPE,
    })
  );

  const result = await execPromise;
  const response = result instanceof Response ? result : result.response;
  assert.equal(response.status, 200);
  assert.deepEqual(
    persistedTokens,
    ["RT_2s_1"],
    "only non-superseded Stage 1 persist may run; Stage 2 fallback must be skipped"
  );
  assert.deepEqual(seenAuthHeaders, ["Bearer AT_2s_reauth"]);

  const finalRow = await db.getProviderConnectionById(connectionId);
  assert.equal(finalRow.accessToken, "AT_2s_reauth");
  assert.equal(finalRow.refreshToken, "RT_2s_reauth");
  assert.equal(psdOf(finalRow).earliestRefreshAt, 1_890_000_000);
});

test("4. ChatGptExecutor preflight superseded by reauth reloads new scopes & tokens and skips stale persist", async (t) => {
  _clearTokenRotationMap();
  _resetCasGuardStats();

  const clientId = "oaiapp_cgpt_preflight_race";
  const subject = "user-cgpt-preflight-race";
  const oldConn = await seedExpiredChatGptConnection({
    name: "ChatGpt Preflight Race",
    subject,
    clientId,
    accessToken: "AT_pre_old",
    refreshToken: "RT_pre_old",
  });
  const connectionId = String(oldConn.id);

  const refreshStarted = deferred<void>();
  const refreshResponse = deferred<Response>();
  const seenAuthHeaders: string[] = [];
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
        access_token: "AT_pre_reauth",
        refresh_token: "RT_pre_reauth",
        id_token: await signIdToken({
          nonce: reauthNonce,
          aud: clientId,
          sub: subject,
          email: "preflight-reauth@example.com",
        }),
        token_type: "Bearer",
        expires_in: 7200,
        scope: CHATGPT_SCOPES,
      });
    }
    if (url === "https://api.openai.com/v1/models") {
      return Response.json({ models: [{ slug: "gpt-5", visibility: "list" }] });
    }
    if (url === "https://api.openai.com/v1/responses") {
      seenAuthHeaders.push(new Headers(init.headers).get("authorization") || "");
      return new Response(
        'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_pre","status":"completed","output":[]}}\n\n',
        { status: 200, headers: { "content-type": "text/event-stream" } }
      );
    }
    throw new Error(`Unexpected fetch: ${url}`);
  });

  const executor = new ChatGptExecutor();
  const persistedCalls: Array<Record<string, unknown>> = [];

  const execPromise = executor.execute({
    model: "gpt-5",
    stream: true,
    body: { input: "hello" },
    credentials: { ...oldConn, connectionId },
    log: silentLog,
    onCredentialsRefreshed: async (newCreds) => {
      persistedCalls.push(newCreds);
      await updateProviderCredentials(connectionId, newCreds);
    },
  });

  await refreshStarted.promise;

  const attempt = await startSessionAttempt(connectionId);
  reauthNonce = attempt.nonce;
  const reauthRes = await sendSession({
    action: "complete-url",
    state: attempt.state,
    callbackUrl: attempt.callback({ code: "code-preflight-race" }),
  });
  assert.equal(reauthRes.status, 200);

  // Stale refresh resolves with expires_in=30 and withdrawn plan scope.
  refreshResponse.resolve(
    Response.json({
      access_token: "AT_pre_stale_narrow",
      refresh_token: "RT_pre_stale_narrow",
      expires_in: 30,
      scope: "openid profile",
    })
  );

  const result = await execPromise;
  const response = result instanceof Response ? result : result.response;
  assert.equal(response.status, 200);
  assert.equal(persistedCalls.length, 0);
  assert.deepEqual(seenAuthHeaders, ["Bearer AT_pre_reauth"]);

  const finalRow = await db.getProviderConnectionById(connectionId);
  assert.equal(finalRow.accessToken, "AT_pre_reauth");
  assert.equal(finalRow.refreshToken, "RT_pre_reauth");
  assert.ok(psdOf(finalRow).scopes?.includes(CHATGPT_PLAN_SCOPE));
});

test("5. BaseExecutor.execute fallback for non-getAccessToken executors guards against external CAS rotation", async (t) => {
  _clearTokenRotationMap();
  _resetCasGuardStats();

  const oldConn = await seedExpiredChatGptConnection({
    name: "Non-getAccessToken Fallback Race",
    subject: "user-non-gat",
    clientId: "oaiapp_non_gat",
    accessToken: "AT_non_gat_old",
    refreshToken: "RT_non_gat_old",
  });
  const connectionId = String(oldConn.id);

  const refreshStarted = deferred<void>();
  const refreshDone = deferred<Record<string, unknown>>();
  const seenAuthHeaders: string[] = [];

  t.mock.method(globalThis, "fetch", async (input: string | URL, init: RequestInit = {}) => {
    if (String(input) === "https://api.openai.com/v1/responses") {
      seenAuthHeaders.push(new Headers(init.headers).get("authorization") || "");
      return new Response(
        'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_ng","status":"completed","output":[]}}\n\n',
        { status: 200, headers: { "content-type": "text/event-stream" } }
      );
    }
    throw new Error(`Unexpected fetch: ${input}`);
  });

  const executor = new NonGetAccessTokenTestExecutor(async () => {
    refreshStarted.resolve();
    return refreshDone.promise;
  });

  const persistedCalls: Array<Record<string, unknown>> = [];
  const execPromise = executor.execute({
    model: "gpt-5",
    stream: true,
    body: { input: "hello" },
    credentials: { ...oldConn, connectionId },
    log: silentLog,
    onCredentialsRefreshed: async (newCreds) => {
      persistedCalls.push(newCreds);
      await updateProviderCredentials(connectionId, newCreds);
    },
  });

  await refreshStarted.promise;

  // External DB rotation without generation bump
  await db.updateProviderConnection(connectionId, {
    accessToken: "AT_non_gat_ext",
    refreshToken: "RT_non_gat_ext",
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  });

  refreshDone.resolve({
    accessToken: "AT_non_gat_stale",
    refreshToken: "RT_non_gat_stale",
    expiresAt: new Date(Date.now() + 1_800_000).toISOString(),
  });

  const result = await execPromise;
  const response = result instanceof Response ? result : result.response;
  assert.equal(response.status, 200);
  assert.equal(persistedCalls.length, 0);
  assert.deepEqual(seenAuthHeaders, ["Bearer AT_non_gat_ext"]);

  const finalRow = await db.getProviderConnectionById(connectionId);
  assert.equal(finalRow.accessToken, "AT_non_gat_ext");
  assert.equal(finalRow.refreshToken, "RT_non_gat_ext");
});
