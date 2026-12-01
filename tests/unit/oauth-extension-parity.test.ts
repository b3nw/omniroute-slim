/**
 * OAuth parity for registered (extension) PKCE providers:
 *  - start-callback-server / poll-callback accept any PKCE provider that declares a
 *    loopback callbackHost, thread per-flow client credentials (or a re-authed
 *    connection's stored ones), persist them, never echo the secret, and sync models.
 *  - POST /exchange re-auth falls back to the connection's stored client credentials
 *    and rejects a connectionId that belongs to another provider.
 *  - OAuthModal re-auth prefills the stored client ID and keeps the secret blank.
 *  - providerSpecificData.clientId / clientSecret are bounded strings.
 *
 * Run: node --import tsx/esm --test tests/unit/oauth-extension-parity.test.ts
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-oauth-ext-parity-"));
process.env.DATA_DIR = TEST_DATA_DIR;

const core = await import("../../src/lib/db/core.ts");
const settingsDb = await import("../../src/lib/db/settings.ts");
const providersDb = await import("../../src/lib/db/providers.ts");
const route = await import("../../src/app/api/oauth/[provider]/[action]/route.ts");
const { PROVIDERS } = await import("../../src/lib/oauth/providers/index.ts");
const { privateModelDiscovery } = await import("../../src/extensions/modelDiscovery.ts");
const { canSubmitCustomClientCredentials, initialCustomClientCredentials } =
  await import("../../src/shared/components/oauthModal/customClientCredentials.ts");
const { updateProviderConnectionSchema } = await import("../../src/shared/validation/schemas.ts");

const here = path.dirname(fileURLToPath(import.meta.url));
const PROVIDER = "test-ext-pkce-loopback";
const OTHER_PROVIDER = "test-ext-other";
const AUTHORIZE_URL = "https://auth.example.test/authorize";

type ExchangeCall = { config: Record<string, unknown>; code: string; redirectUri: string };
const exchangeCalls: ExchangeCall[] = [];
const syncCalls: Array<Record<string, unknown>> = [];
const cleanupTimers: ReturnType<typeof setTimeout>[] = [];
let emailCounter = 0;

const registry = PROVIDERS as unknown as Record<string, unknown>;
type CallbackState = { port: number; state: string; close?: () => void };
const callbackStates = () =>
  (globalThis as unknown as { __pkceCallbackStates: Record<string, CallbackState | undefined> })
    .__pkceCallbackStates;

test.before(async () => {
  await settingsDb.updateSettings({ requireLogin: false });
  // A synthetic extension provider: PKCE with a 127.0.0.1-registered OAuth client and
  // no built-in client credentials (they come from the flow or the stored connection).
  registry[PROVIDER] = {
    config: { clientId: "", clientSecret: "", authorizeUrl: AUTHORIZE_URL },
    flowType: "authorization_code_pkce",
    callbackPath: "/auth/callback",
    callbackHost: "127.0.0.1",
    buildAuthUrl: (
      config: Record<string, string>,
      redirectUri: string,
      state: string,
      codeChallenge: string
    ) => {
      if (!config.clientId) return null;
      const params = new URLSearchParams({
        client_id: config.clientId,
        redirect_uri: redirectUri,
        state,
        code_challenge: codeChallenge,
      });
      return `${config.authorizeUrl}?${params.toString()}`;
    },
    exchangeToken: async (config: Record<string, unknown>, code: string, redirectUri: string) => {
      exchangeCalls.push({ config, code, redirectUri });
      // A distinct account per flow, so re-auth can only match through connectionId.
      const email = `user-${(emailCounter += 1)}@example.test`;
      return { access_token: `at-${code}`, refresh_token: `rt-${code}`, email };
    },
    mapTokens: (tokens: Record<string, string>) => ({
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token,
      expiresIn: 3600,
      email: tokens.email,
      providerSpecificData: { tokenType: "Bearer" },
    }),
  };
  privateModelDiscovery[PROVIDER] = {
    syncOnConnect: true,
    discoverModels: async (context) => {
      syncCalls.push(context);
      return null;
    },
  };
});

test.afterEach(() => {
  exchangeCalls.length = 0;
  syncCalls.length = 0;
  const state = callbackStates()[PROVIDER];
  if (state?.close) state.close();
  delete callbackStates()[PROVIDER];
});

test.after(() => {
  // The route arms a 5-minute cleanup timer per callback server; do not wait for it.
  for (const timer of cleanupTimers) clearTimeout(timer);
  delete registry[PROVIDER];
  delete privateModelDiscovery[PROVIDER];
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

/** GET an OAuth action, recording the cleanup timers it arms. */
async function getAction(provider: string, action: string, query = "") {
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => {
    const timer = realSetTimeout(...args);
    cleanupTimers.push(timer);
    return timer;
  }) as typeof setTimeout;
  try {
    const response = await route.GET(
      new Request(`http://localhost:20128/api/oauth/${provider}/${action}${query}`),
      { params: Promise.resolve({ provider, action }) }
    );
    return { status: response.status, text: await response.text() };
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
}

async function postAction(provider: string, action: string, body: Record<string, unknown>) {
  const response = await route.POST(
    new Request(`http://localhost:20128/api/oauth/${provider}/${action}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ provider, action }) }
  );
  return { status: response.status, text: await response.text() };
}

/** Whether `host:port` can still be bound (false when a listener already covers it). */
function canListen(port: number, host: string): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.once("error", () => resolve(false));
    probe.listen(port, host, () => probe.close(() => resolve(true)));
  });
}

async function createConnection(provider: string, providerSpecificData: Record<string, unknown>) {
  const connection = await providersDb.createProviderConnection({
    provider,
    authType: "oauth",
    accessToken: "old-access-token",
    refreshToken: "old-refresh-token",
    email: `owner-${(emailCounter += 1)}@example.test`,
    providerSpecificData,
  });
  return String(connection.id);
}

async function completeCallbackFlow(connectionId?: string) {
  const state = callbackStates()[PROVIDER];
  assert.ok(state, "callback server state is registered");
  const callback = await fetch(
    `http://127.0.0.1:${state.port}/auth/callback?code=the-code&state=${state.state}`
  );
  assert.equal(callback.status, 200);
  await callback.text();
  return postAction(PROVIDER, "poll-callback", connectionId ? { connectionId } : {});
}

// ── Callback-server route ─────────────────────────────────────────────────────

test("start-callback-server rejects providers without a declared loopback callback", async () => {
  for (const provider of ["claude", "constructor", "no-such-provider"]) {
    const { status } = await getAction(provider, "start-callback-server");
    assert.equal(status, 400, `${provider} must not start a callback server`);
  }
  const poll = await postAction("claude", "poll-callback", {});
  assert.equal(poll.status, 400);
});

test("extension PKCE loopback provider runs start-callback-server + poll-callback", async () => {
  const start = await getAction(
    PROVIDER,
    "start-callback-server",
    "?client_id=flow-client-id&client_secret=flow-client-secret"
  );
  assert.equal(start.status, 200, start.text);
  assert.ok(!start.text.includes("flow-client-secret"), "the client secret is never echoed");
  const started = JSON.parse(start.text);
  const state = callbackStates()[PROVIDER];
  assert.equal(started.redirectUri, `http://127.0.0.1:${state.port}/auth/callback`);
  const authUrl = new URL(started.authUrl);
  assert.equal(`${authUrl.origin}${authUrl.pathname}`, AUTHORIZE_URL);
  assert.equal(authUrl.searchParams.get("client_id"), "flow-client-id");
  assert.equal(authUrl.searchParams.get("redirect_uri"), started.redirectUri);

  if (process.platform === "linux") {
    // A 0.0.0.0 listener would also cover 127.0.0.2; a 127.0.0.1-only one does not.
    assert.equal(await canListen(state.port, "127.0.0.2"), true, "bound to 127.0.0.1 only");
  }

  const poll = await completeCallbackFlow();
  assert.equal(poll.status, 200, poll.text);
  assert.ok(!poll.text.includes("flow-client-secret"), "the client secret is never echoed");
  const polled = JSON.parse(poll.text);
  assert.equal(polled.success, true);

  assert.equal(exchangeCalls.length, 1);
  assert.equal(exchangeCalls[0].code, "the-code");
  assert.equal(exchangeCalls[0].redirectUri, started.redirectUri);
  assert.equal(exchangeCalls[0].config.clientId, "flow-client-id");
  assert.equal(exchangeCalls[0].config.clientSecret, "flow-client-secret");

  const saved = await providersDb.getProviderConnectionById(polled.connection.id);
  assert.equal(saved?.provider, PROVIDER);
  assert.equal(saved?.providerSpecificData?.clientId, "flow-client-id");
  assert.equal(saved?.providerSpecificData?.clientSecret, "flow-client-secret");
  assert.equal(saved?.providerSpecificData?.tokenType, "Bearer");

  assert.equal(syncCalls.length, 1, "models are synced on connect");
  assert.equal(syncCalls[0].provider, PROVIDER);
  assert.equal(syncCalls[0].connectionId, polled.connection.id);
});

test("start-callback-server re-auth falls back to the connection's stored client", async () => {
  const connectionId = await createConnection(PROVIDER, {
    clientId: "stored-client-id",
    clientSecret: "stored-client-secret",
  });
  const start = await getAction(
    PROVIDER,
    "start-callback-server",
    `?connection_id=${encodeURIComponent(connectionId)}`
  );
  assert.equal(start.status, 200, start.text);
  assert.ok(!start.text.includes("stored-client-secret"));
  const authUrl = new URL(JSON.parse(start.text).authUrl);
  assert.equal(authUrl.searchParams.get("client_id"), "stored-client-id");

  const poll = await completeCallbackFlow(connectionId);
  assert.equal(poll.status, 200, poll.text);
  assert.equal(JSON.parse(poll.text).connection.id, connectionId);
  assert.equal(exchangeCalls[0].config.clientSecret, "stored-client-secret");

  const saved = await providersDb.getProviderConnectionById(connectionId);
  assert.equal(saved?.providerSpecificData?.clientId, "stored-client-id");
  assert.equal(saved?.providerSpecificData?.clientSecret, "stored-client-secret");
});

test("start-callback-server rejects another provider's connectionId", async () => {
  const otherId = await createConnection(OTHER_PROVIDER, {
    clientId: "other-client-id",
    clientSecret: "other-client-secret",
  });
  const start = await getAction(
    PROVIDER,
    "start-callback-server",
    `?connection_id=${encodeURIComponent(otherId)}`
  );
  assert.equal(start.status, 400);
  assert.ok(!start.text.includes("other-client-secret"));
  assert.equal(callbackStates()[PROVIDER], undefined, "no callback server was started");
});

test("start-callback-server without a client ID closes the listener and returns 400", async () => {
  // Pin the listener to a known free port so its release can be observed.
  const port = await new Promise<number>((resolve) => {
    const probe = net.createServer();
    probe.listen(0, "127.0.0.1", () => {
      const { port: freePort } = probe.address() as net.AddressInfo;
      probe.close(() => resolve(freePort));
    });
  });
  const providerEntry = registry[PROVIDER] as Record<string, unknown>;
  providerEntry.fixedPort = port;
  try {
    const start = await getAction(PROVIDER, "start-callback-server");
    assert.equal(start.status, 400, start.text);
    assert.equal(
      JSON.parse(start.text).error,
      "Missing OAuth authorization URL or client credentials"
    );
    assert.equal(callbackStates()[PROVIDER], undefined, "no callback session is kept");

    let released = false;
    for (let attempt = 0; attempt < 20 && !released; attempt += 1) {
      released = await canListen(port, "127.0.0.1");
      if (!released) await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(released, true, "the loopback listener is closed immediately");
  } finally {
    delete providerEntry.fixedPort;
  }
});

// ── POST /exchange re-auth ────────────────────────────────────────────────────

const EXCHANGE_BODY = {
  code: "reauth-code",
  redirectUri: "http://127.0.0.1:20128/auth/callback",
  codeVerifier: "verifier",
};

test("exchange re-auth falls back to the stored client ID and secret", async () => {
  const connectionId = await createConnection(PROVIDER, {
    clientId: "stored-client-id",
    clientSecret: "stored-client-secret",
  });

  const res = await postAction(PROVIDER, "exchange", { ...EXCHANGE_BODY, connectionId });
  assert.equal(res.status, 200, res.text);
  assert.ok(!res.text.includes("stored-client-secret"));
  assert.equal(JSON.parse(res.text).connection.id, connectionId);
  assert.equal(exchangeCalls.length, 1);
  assert.equal(exchangeCalls[0].config.clientId, "stored-client-id");
  assert.equal(exchangeCalls[0].config.clientSecret, "stored-client-secret");

  // Stored credentials survive the re-auth update rather than being wiped.
  const saved = await providersDb.getProviderConnectionById(connectionId);
  assert.equal(saved?.providerSpecificData?.clientId, "stored-client-id");
  assert.equal(saved?.providerSpecificData?.clientSecret, "stored-client-secret");
  assert.equal(saved?.accessToken, "at-reauth-code");
  assert.equal(syncCalls.length, 1);
});

test("exchange re-auth keeps a supplied client ID and fills only the blank secret", async () => {
  const connectionId = await createConnection(PROVIDER, {
    clientId: "stored-client-id",
    clientSecret: "stored-client-secret",
  });

  const res = await postAction(PROVIDER, "exchange", {
    ...EXCHANGE_BODY,
    connectionId,
    clientId: "new-client-id",
    clientSecret: "   ",
  });
  assert.equal(res.status, 200, res.text);
  assert.equal(exchangeCalls[0].config.clientId, "new-client-id");
  assert.equal(exchangeCalls[0].config.clientSecret, "stored-client-secret");
  const saved = await providersDb.getProviderConnectionById(connectionId);
  assert.equal(saved?.providerSpecificData?.clientId, "new-client-id");
  assert.equal(saved?.providerSpecificData?.clientSecret, "stored-client-secret");
});

test("exchange rejects a connectionId that belongs to another provider", async () => {
  const otherId = await createConnection(OTHER_PROVIDER, {
    clientId: "other-client-id",
    clientSecret: "other-client-secret",
  });

  const res = await postAction(PROVIDER, "exchange", { ...EXCHANGE_BODY, connectionId: otherId });
  assert.equal(res.status, 400);
  assert.ok(!res.text.includes("other-client-secret"));
  assert.equal(exchangeCalls.length, 0, "no token exchange with another provider's client");
  const other = await providersDb.getProviderConnectionById(otherId);
  assert.equal(other?.accessToken, "old-access-token");
});

// ── OAuthModal re-auth state ──────────────────────────────────────────────────

test("OAuthModal re-auth prefills the stored client ID and keeps the secret blank", () => {
  assert.deepEqual(
    initialCustomClientCredentials({
      id: "conn-1",
      providerSpecificData: { clientId: "stored-client-id", clientSecret: "stored-secret" },
    }),
    { clientId: "stored-client-id", clientSecret: "" }
  );
  assert.deepEqual(initialCustomClientCredentials({ id: "conn-1" }), {
    clientId: "",
    clientSecret: "",
  });
  assert.deepEqual(
    initialCustomClientCredentials({ id: "conn-1", providerSpecificData: { clientId: 42 } }),
    { clientId: "", clientSecret: "" }
  );
  assert.deepEqual(initialCustomClientCredentials(null), { clientId: "", clientSecret: "" });
});

test("custom config step allows a blank secret only on re-auth", () => {
  assert.equal(canSubmitCustomClientCredentials("id", "secret", false), true);
  assert.equal(canSubmitCustomClientCredentials("id", "  ", false), false);
  assert.equal(canSubmitCustomClientCredentials("id", "", true), true);
  assert.equal(canSubmitCustomClientCredentials("  ", "secret", true), false);
});

test("OAuthModal seeds its custom credentials from the re-auth connection", () => {
  const modalSource = fs.readFileSync(
    path.join(here, "../../src/shared/components/OAuthModal.tsx"),
    "utf8"
  );
  assert.match(modalSource, /initialCustomClientCredentials\(reauthConnection\)/);
  assert.match(modalSource, /isReauth=\{Boolean\(reauthConnection\?\.id\)\}/);
  assert.match(modalSource, /connectionId: reauthConnection\?\.id/);
});

// ── providerSpecificData validation ───────────────────────────────────────────

test("providerSpecificData client credentials must be strings up to 500 chars", () => {
  const parse = (providerSpecificData: Record<string, unknown>) =>
    updateProviderConnectionSchema.safeParse({ providerSpecificData }).success;

  assert.equal(parse({ clientId: "id", clientSecret: "secret" }), true);
  assert.equal(parse({ clientId: "x".repeat(500), clientSecret: "y".repeat(500) }), true);
  assert.equal(parse({ clientId: null }), true);
  assert.equal(parse({ tag: "unrelated" }), true);

  for (const key of ["clientId", "clientSecret"]) {
    assert.equal(parse({ [key]: 123 }), false, `${key} must be a string`);
    assert.equal(parse({ [key]: { nested: true } }), false, `${key} must be a string`);
    assert.equal(parse({ [key]: "z".repeat(501) }), false, `${key} is capped at 500 chars`);
  }
});
