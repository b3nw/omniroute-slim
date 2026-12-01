import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

// Isolate the DB before importing any module that opens it.
const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-renderhour-routes-"));
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.API_KEY_SECRET = process.env.API_KEY_SECRET || "renderhour-routes-test-secret";

const core = await import("../../src/lib/db/core.ts");
const providersDb = await import("../../src/lib/db/providers.ts");
const settingsDb = await import("../../src/lib/db/settings.ts");
const videoRoute = await import("../../src/app/api/v1/videos/generations/route.ts");
const speechRoute = await import("../../src/app/api/v1/audio/speech/route.ts");
const { handleImageGeneration } = await import("../../open-sse/handlers/imageGeneration.ts");
const { executeImageWithCredentialFallback } =
  await import("../../src/sse/services/imageCredentialRetry.ts");
const { resolveProxyForRequest } = await import("../../open-sse/utils/proxyFetch.ts");
const { OAUTH_ENDPOINTS } = await import("../../open-sse/config/constants.ts");

const BASE = "https://renderhour.com";
const originalFetch = globalThis.fetch;

test.afterEach(() => {
  globalThis.fetch = originalFetch;
});

test.after(() => {
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

async function resetStorage() {
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  fs.mkdirSync(TEST_DATA_DIR, { recursive: true });
}

/** A reachable local listener standing in for the connection's proxy (T14 probes it). */
async function withProxyListener(fn: (proxy: { host: string; port: number }) => Promise<void>) {
  const server = http.createServer((_req, res) => res.end("ok"));
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const { port } = server.address() as { port: number };
  try {
    await fn({ host: "127.0.0.1", port });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

// Unique per test: refresh results are cached by refresh token.
let seq = 0;

/** A signed-in RenderHour connection whose access token has expired, behind a pinned proxy. */
async function expiredOAuthConnection(proxy: { host: string; port: number }) {
  seq += 1;
  const connection = (await providersDb.createProviderConnection({
    provider: "renderhour",
    authType: "oauth",
    name: `renderhour-${seq}`,
    accessToken: `rhat_expired_${seq}`,
    refreshToken: `rhrt_old_${seq}`,
    expiresAt: new Date(Date.now() - 60_000).toISOString(),
    isActive: true,
    testStatus: "active",
  })) as { id: string };
  await settingsDb.setProxyForLevel("key", connection.id, { type: "http", ...proxy });
  return { id: connection.id, fresh: `rhat_fresh_${seq}` };
}

type Call = { step: string; auth?: string; proxySource: string; proxyUrl: string | null };

/** Fake token endpoint + RenderHour job API that records each call's auth and proxy route. */
function fakeRenderhour(freshToken: string, outputUrl: string) {
  const calls: Call[] = [];
  globalThis.fetch = (async (input: string | URL, init: RequestInit = {}) => {
    const url = String(input);
    const headers = (init.headers ?? {}) as Record<string, string>;
    const route = resolveProxyForRequest(url);
    const record = (step: string) =>
      calls.push({
        step,
        auth: headers.Authorization,
        proxySource: route.source,
        proxyUrl: route.proxyUrl,
      });
    if (url === OAUTH_ENDPOINTS.renderhour.token) {
      record("refresh");
      return Response.json({
        access_token: freshToken,
        refresh_token: "rhrt_new",
        expires_in: 3600,
      });
    }
    if (url === `${BASE}/v1/generations`) {
      record("submit");
      return Response.json({ id: "job-1", status: "queued", outputs: [] }, { status: 201 });
    }
    if (url === `${BASE}/v1/generations/job-1`) {
      record("poll");
      return Response.json({
        id: "job-1",
        status: "succeeded",
        outputs: [{ asset_id: "o1", content_type: "audio/mpeg", url: outputUrl }],
      });
    }
    if (url === outputUrl) {
      record("file");
      return new Response(new Uint8Array([7, 8, 9]), { headers: { "content-type": "audio/mpeg" } });
    }
    throw new Error(`Unexpected URL: ${url}`);
  }) as typeof fetch;
  return calls;
}

function assertRefreshedInsideProxy(
  calls: Call[],
  freshToken: string,
  proxy: { host: string; port: number }
) {
  const steps = calls.map((call) => call.step);
  assert.equal(steps[0], "refresh", `the token is refreshed before the job starts: ${steps}`);
  const jobCalls = calls.filter((call) => call.step === "submit" || call.step === "poll");
  assert.ok(jobCalls.length >= 2);
  for (const call of jobCalls) assert.equal(call.auth, `Bearer ${freshToken}`);
  for (const call of calls) {
    assert.equal(call.proxySource, "context", `${call.step} ran outside the proxy context`);
    assert.ok(
      call.proxyUrl?.includes(`${proxy.host}:${proxy.port}`),
      `${call.step} did not use the connection's proxy: ${call.proxyUrl}`
    );
  }
}

test("video route refreshes an expired RenderHour token inside the connection's proxy before submitting", async () => {
  await resetStorage();
  await withProxyListener(async (proxy) => {
    const { fresh } = await expiredOAuthConnection(proxy);
    const calls = fakeRenderhour(fresh, `${BASE}/files/v1`);

    const response = await videoRoute.POST(
      new Request("http://localhost/api/v1/videos/generations", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "renderhour/kling-3.0",
          prompt: "the fox runs",
          poll_interval_ms: 1,
        }),
      })
    );

    assert.equal(response.status, 200, await response.clone().text());
    const payload = (await response.json()) as { data: Array<{ url: string }> };
    assert.deepEqual(
      payload.data.map((item) => item.url),
      [`${BASE}/files/v1`]
    );
    assertRefreshedInsideProxy(calls, fresh, proxy);
  });
});

test("speech route refreshes an expired RenderHour token inside the connection's proxy before submitting", async () => {
  await resetStorage();
  await withProxyListener(async (proxy) => {
    const { fresh } = await expiredOAuthConnection(proxy);
    const calls = fakeRenderhour(fresh, `${BASE}/files/s1`);

    const response = await speechRoute.POST(
      new Request("http://localhost/api/v1/audio/speech", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "renderhour/eleven-v4",
          input: "Hello there",
          poll_interval_ms: 1,
        }),
      })
    );

    assert.equal(response.status, 200, await response.clone().text());
    assert.deepEqual(new Uint8Array(await response.arrayBuffer()), new Uint8Array([7, 8, 9]));
    assertRefreshedInsideProxy(calls, fresh, proxy);
    assert.equal(calls.at(-1)?.step, "file");
  });
});

test("images: a 401 before the job is accepted rotates accounts; a 401 polling an accepted job is never resubmitted", async () => {
  await resetStorage();
  const submits: string[] = [];
  let pollStatus = 200;
  globalThis.fetch = (async (input: string | URL, init: RequestInit = {}) => {
    const url = String(input);
    const auth = ((init.headers ?? {}) as Record<string, string>).Authorization;
    if (url === `${BASE}/v1/generations`) {
      submits.push(auth);
      if (auth === "Bearer rh_revoked") {
        return Response.json(
          { error: { code: "unauthorized", message: "bad key" } },
          { status: 401 }
        );
      }
      return Response.json({ id: "job-1", status: "queued", outputs: [] }, { status: 201 });
    }
    if (url === `${BASE}/v1/generations/job-1`) {
      if (pollStatus !== 200) {
        return Response.json(
          { error: { code: "unauthorized", message: "expired" } },
          { status: 401 }
        );
      }
      return Response.json({
        id: "job-1",
        status: "succeeded",
        outputs: [{ asset_id: "a1", content_type: "image/png", url: `${BASE}/files/a1` }],
      });
    }
    if (url === `${BASE}/files/a1`) return new Response(new Uint8Array([1, 2, 3]));
    throw new Error(`Unexpected URL: ${url}`);
  }) as typeof fetch;

  const body = { model: "renderhour/z-image", prompt: "a fox", poll_interval_ms: 1 };
  const execute = (credentials: unknown) => handleImageGeneration({ body, credentials, log: null });

  // Refused at submit: nothing was accepted, so the next account is tried.
  const rotated = await executeImageWithCredentialFallback({
    provider: "renderhour",
    requestedModel: "z-image",
    credentials: { connectionId: "rh-a", apiKey: "rh_revoked" },
    execute,
    selectNextCredentials: async () => ({ connectionId: "rh-b", apiKey: "rh_good" }),
  });
  assert.equal(rotated.result.success, true);
  assert.deepEqual(submits, ["Bearer rh_revoked", "Bearer rh_good"]);

  // Refused while polling an accepted (billed) job: reported, not submitted again.
  submits.length = 0;
  pollStatus = 401;
  let selections = 0;
  const accepted = await executeImageWithCredentialFallback({
    provider: "renderhour",
    requestedModel: "z-image",
    credentials: { connectionId: "rh-b", apiKey: "rh_good" },
    execute,
    selectNextCredentials: async () => {
      selections += 1;
      return { connectionId: "rh-c", apiKey: "rh_other" };
    },
  });
  assert.equal(accepted.result.success, false);
  assert.equal(accepted.result.status, 502);
  assert.match(String(accepted.result.error), /Accepted RenderHour job job-1/);
  assert.equal(selections, 0);
  assert.deepEqual(submits, ["Bearer rh_good"]);
});
