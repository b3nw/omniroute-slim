import test from "node:test";
import assert from "node:assert/strict";
import { setupSettingsFixture } from "./_mocks/settings.ts";

const fixture = setupSettingsFixture("remote-connect-body-limit-26");
process.env.OMNIROUTE_DISABLE_REDIS_AUTH_CACHE = "1";
process.env.CLAUDE_OAUTH_CLIENT_ID = "9d1c250a-e61b-44d9-88ed-5944d1962f5e";

const core = await import("../../src/lib/db/core.ts");
const settingsDb = await import("../../src/lib/db/settings.ts");
const {
  createDeviceFlowTicket,
  peekDeviceFlowTicket,
  getDeviceFlowTicketStatus,
  resetDeviceFlowRateLimitForTests,
} = await import("../../src/lib/oauth/deviceFlowTickets.ts");
const { CLAUDE_CONFIG } = await import("../../src/lib/oauth/constants/oauth.ts");
const connectRoute = await import("../../src/app/api/connect/[provider]/[token]/route.ts");
const legacyCodexRoute = await import("../../src/app/api/codex/connect/[token]/route.ts");
const bodySizeGuardModule = await import("../../src/shared/middleware/bodySizeGuard.ts");
const bodySizeGuard = bodySizeGuardModule as unknown as Record<string, unknown>;

const EXPECTED_LIMIT = 64 * 1024;
const overLimitBytes =
  (typeof bodySizeGuard.MAX_REMOTE_CONNECT_BODY_BYTES === "number"
    ? bodySizeGuard.MAX_REMOTE_CONNECT_BODY_BYTES
    : EXPECTED_LIMIT) + 1;

const originalFetch = globalThis.fetch;
const encoder = new TextEncoder();

function splitIntoChunks(payload: string, chunkSize = 8192): Uint8Array[] {
  const bytes = encoder.encode(payload);
  const chunks: Uint8Array[] = [];
  for (let offset = 0; offset < bytes.byteLength; offset += chunkSize) {
    chunks.push(bytes.subarray(offset, offset + chunkSize));
  }
  return chunks;
}

function makeChunkedStreamRequest(
  url: string,
  chunks: readonly Uint8Array[],
  headers?: Record<string, string>
): Request {
  const init: RequestInit & { duplex: "half" } = {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...headers,
    },
    body: new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) {
          controller.enqueue(chunk);
        }
        controller.close();
      },
    }),
    duplex: "half",
  };
  return new Request(url, init);
}

function createClaudeTicket(suffix: string) {
  const pkce = {
    codeVerifier: `verifier-body-limit-${suffix}`,
    state: `state-body-limit-${suffix}`,
    redirectUri: CLAUDE_CONFIG.redirectUri,
    authUrl: "https://claude.ai/oauth/authorize?code=true",
  };
  const { token } = createDeviceFlowTicket("claude", undefined, {
    flowKind: "code_paste",
    pkce,
  });
  return { token, pkce };
}

function installClaudeSuccessFetch(email: string): void {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === CLAUDE_CONFIG.tokenUrl) {
      return new Response(
        JSON.stringify({
          access_token: "claude-access-tok-ok",
          refresh_token: "claude-refresh-tok-ok",
          expires_in: 3600,
          scope: CLAUDE_CONFIG.scopes.join(" "),
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }
    if (url.includes("/api/claude_cli/bootstrap")) {
      return new Response(
        JSON.stringify({
          oauth_account: {
            account_uuid: "acct-body-limit-1",
            account_email: email,
            organization_uuid: "org-body-limit-1",
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }
    throw new Error(`Unexpected fetch URL: ${url}`);
  }) as typeof fetch;
}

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

test("MAX_REMOTE_CONNECT_BODY_BYTES is exported as 64 KiB", () => {
  assert.equal(bodySizeGuard.MAX_REMOTE_CONNECT_BODY_BYTES, EXPECTED_LIMIT);
});

test("POST /api/connect/claude/[token] rejects chunked over-limit body with 413 and leaves ticket pending", async () => {
  const { token, pkce } = createClaudeTicket("chunked");
  let fetchCalled = false;
  globalThis.fetch = (async () => {
    fetchCalled = true;
    throw new Error("Upstream token exchange must not run on oversize body");
  }) as typeof fetch;

  const oversizePayload = JSON.stringify({
    code: `code_over_limit#${pkce.state}`,
    pad: "x".repeat(overLimitBytes),
  });
  const req = makeChunkedStreamRequest(
    `https://router.example/api/connect/claude/${token}`,
    splitIntoChunks(oversizePayload)
  );
  assert.equal(req.headers.get("content-length"), null);

  const res = await connectRoute.POST(req, {
    params: Promise.resolve({ provider: "claude", token }),
  });

  assert.equal(res.status, 413);
  assert.deepEqual(await res.json(), { success: false, error: "Request body too large" });
  assert.equal(fetchCalled, false, "upstream exchange must not be reached on 413");
  assert.equal(peekDeviceFlowTicket(token)?.status, "pending");

  // Ticket must still complete normally with a small valid payload afterwards.
  installClaudeSuccessFetch("after-413@example.com");
  const followUpRes = await connectRoute.POST(
    new Request(`https://router.example/api/connect/claude/${token}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: `code_ok#${pkce.state}` }),
    }),
    { params: Promise.resolve({ provider: "claude", token }) }
  );

  assert.equal(followUpRes.status, 200);
  const followUpBody = (await followUpRes.json()) as { success: boolean };
  assert.equal(followUpBody.success, true);
  assert.equal(getDeviceFlowTicketStatus(token, "claude").status, "completed");
});

test("POST /api/connect/claude/[token] rejects dishonest small Content-Length with over-limit stream (413) and leaves ticket pending", async () => {
  const { token, pkce } = createClaudeTicket("dishonest-cl");
  let fetchCalled = false;
  globalThis.fetch = (async () => {
    fetchCalled = true;
    throw new Error("Upstream token exchange must not run on dishonest Content-Length");
  }) as typeof fetch;

  const oversizePayload = JSON.stringify({
    code: `code_over_limit#${pkce.state}`,
    pad: "x".repeat(overLimitBytes),
  });
  const req = makeChunkedStreamRequest(
    `https://router.example/api/connect/claude/${token}`,
    splitIntoChunks(oversizePayload),
    { "content-length": "32" }
  );

  const res = await connectRoute.POST(req, {
    params: Promise.resolve({ provider: "claude", token }),
  });

  assert.equal(res.status, 413);
  assert.deepEqual(await res.json(), { success: false, error: "Request body too large" });
  assert.equal(fetchCalled, false);
  assert.equal(peekDeviceFlowTicket(token)?.status, "pending");
});

test("POST /api/connect/claude/[token] rejects declared oversize Content-Length with 413 and leaves ticket pending", async () => {
  const { token, pkce } = createClaudeTicket("declared-cl");
  let fetchCalled = false;
  globalThis.fetch = (async () => {
    fetchCalled = true;
    throw new Error("Upstream token exchange must not run on declared oversize Content-Length");
  }) as typeof fetch;

  const req = new Request(`https://router.example/api/connect/claude/${token}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "content-length": String(EXPECTED_LIMIT + 1024),
    },
    body: JSON.stringify({ code: `code_declared#${pkce.state}` }),
  });

  const res = await connectRoute.POST(req, {
    params: Promise.resolve({ provider: "claude", token }),
  });

  assert.equal(res.status, 413);
  assert.deepEqual(await res.json(), { success: false, error: "Request body too large" });
  assert.equal(fetchCalled, false);
  assert.equal(peekDeviceFlowTicket(token)?.status, "pending");
});

test("POST /api/connect/claude/[token] control: small valid completion body completes ticket normally", async () => {
  const { token, pkce } = createClaudeTicket("control");
  installClaudeSuccessFetch("control@example.com");

  const res = await connectRoute.POST(
    new Request(`https://router.example/api/connect/claude/${token}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: `code_ok#${pkce.state}` }),
    }),
    { params: Promise.resolve({ provider: "claude", token }) }
  );

  assert.equal(res.status, 200);
  const body = (await res.json()) as { success: boolean };
  assert.equal(body.success, true);
  assert.equal(getDeviceFlowTicketStatus(token, "claude").status, "completed");
});

test("POST /api/codex/connect/[token] legacy route rejects chunked over-limit body with 413 and leaves ticket pending, while valid small payload completes", async () => {
  const { token } = createDeviceFlowTicket("codex", undefined, { flowKind: "browser_device" });
  const oversizePayload = JSON.stringify({
    access_token: "codex-over-limit-tok",
    expires_in: 3600,
    pad: "x".repeat(overLimitBytes),
  });

  const oversizeReq = makeChunkedStreamRequest(
    `https://router.example/api/codex/connect/${token}`,
    splitIntoChunks(oversizePayload)
  );
  assert.equal(oversizeReq.headers.get("content-length"), null);

  const oversizeRes = await legacyCodexRoute.POST(oversizeReq, {
    params: Promise.resolve({ token }),
  });

  assert.equal(oversizeRes.status, 413);
  assert.deepEqual(await oversizeRes.json(), { success: false, error: "Request body too large" });
  assert.equal(peekDeviceFlowTicket(token)?.status, "pending");

  const validRes = await legacyCodexRoute.POST(
    new Request(`https://router.example/api/codex/connect/${token}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ access_token: "codex-ok-tok", expires_in: 3600 }),
    }),
    { params: Promise.resolve({ token }) }
  );

  assert.equal(validRes.status, 200);
  const validBody = (await validRes.json()) as { success: boolean };
  assert.equal(validBody.success, true);
  assert.equal(getDeviceFlowTicketStatus(token, "codex").status, "completed");
});

test("POST connect routes preserve 400 Invalid JSON body for malformed or empty bodies under limit", async () => {
  const { token: claudeToken } = createClaudeTicket("invalid-json");
  const { token: codexToken } = createDeviceFlowTicket("codex", undefined, {
    flowKind: "browser_device",
  });

  for (const rawBody of ["{bad-json", ""]) {
    const claudeRes = await connectRoute.POST(
      new Request(`https://router.example/api/connect/claude/${claudeToken}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: rawBody,
      }),
      { params: Promise.resolve({ provider: "claude", token: claudeToken }) }
    );
    assert.equal(claudeRes.status, 400);
    assert.deepEqual(await claudeRes.json(), { success: false, error: "Invalid JSON body" });
    assert.equal(peekDeviceFlowTicket(claudeToken)?.status, "pending");

    const codexRes = await legacyCodexRoute.POST(
      new Request(`https://router.example/api/codex/connect/${codexToken}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: rawBody,
      }),
      { params: Promise.resolve({ token: codexToken }) }
    );
    assert.equal(codexRes.status, 400);
    assert.deepEqual(await codexRes.json(), { success: false, error: "Invalid JSON body" });
    assert.equal(peekDeviceFlowTicket(codexToken)?.status, "pending");
  }
});
