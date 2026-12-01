/**
 * /v1/embeddings abort classification regressions (Codex round 2 [P2]).
 *
 * A client cancel (request.signal), a hedge cancellation, or a combo per-target/global
 * timeout rejects the upstream fetch (or the body read) with an AbortError or the raw
 * abort reason. handleEmbedding used to treat every rejection as a 502 provider error,
 * so combo.ts — which only stops on 499 — recorded a model lockout and a provider
 * cooldown for a healthy target, failed over to the next step on a cancelled request,
 * and locked the next client out with 503 ALL_TARGETS_SKIPPED. These tests pin the
 * 499 contract (504 call_logs observability for OmniRoute's own timeouts), the
 * timeout disarm/selected-connection propagation, and the genuine-502 control.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-embed-abort-"));
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.DISABLE_SQLITE_AUTO_BACKUP = "true";
process.env.API_KEY_SECRET = process.env.API_KEY_SECRET || "embed-abort-secret";

const core = await import("../../src/lib/db/core.ts");
const providersDb = await import("../../src/lib/db/providers.ts");
const apiKeysDb = await import("../../src/lib/db/apiKeys.ts");
const settingsDb = await import("../../src/lib/db/settings.ts");
const { invalidateDbCache } = await import("../../src/lib/db/readCache.ts");
const { createCombo } = await import("../../src/lib/db/combos.ts");
const callLogs = await import("../../src/lib/usage/callLogs.ts");
const { createEmbeddingResponse } = await import("../../src/lib/embeddings/service.ts");
const { handleEmbedding } = await import("../../open-sse/handlers/embeddings.ts");
const embeddingsRoute = await import("../../src/app/api/v1/embeddings/route.ts");
const providerEmbeddingsRoute =
  await import("../../src/app/api/v1/providers/[provider]/embeddings/route.ts");
const { clearAllModelLockouts, getAllModelLockouts, getModelLockoutInfo } =
  await import("../../open-sse/services/accountFallback.ts");
const { clearCooldownState, getCooldownEntryCount, isProviderInCooldown } =
  await import("../../open-sse/services/providerCooldownTracker.ts");
const { isConnectionTimeoutDemoted, resetConnectionTimeoutHealthForTests } =
  await import("../../open-sse/services/combo/connectionTimeoutHealth.ts");
const {
  COMBO_GLOBAL_TIMEOUT_REASON,
  COMBO_HEDGE_CANCELLED_REASON,
  COMBO_PER_MODEL_TIMEOUT_REASON,
} = await import("../../open-sse/services/combo/comboAbortReasons.ts");

const MODEL = "mistral/mistral-embed";
const RAW_MODEL = "mistral-embed";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type CallLogRow = Awaited<ReturnType<typeof callLogs.getCallLogs>>[number];
type UpstreamCall = { url: string; key: string; signal: AbortSignal | null };
type Plan = (call: UpstreamCall) => Promise<Response>;

function resetStorage() {
  core.resetDbInstance();
  apiKeysDb.resetApiKeyState();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  fs.mkdirSync(TEST_DATA_DIR, { recursive: true });
  invalidateDbCache();
  clearAllModelLockouts();
  clearCooldownState();
  resetConnectionTimeoutHealthForTests();
}

test.beforeEach(() => {
  resetStorage();
});

test.after(() => {
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

async function seedConnection(name: string, priority: number): Promise<string> {
  const conn = (await providersDb.createProviderConnection({
    provider: "mistral",
    authType: "apikey",
    name,
    apiKey: `key-${name}`,
    priority,
    isActive: true,
    testStatus: "active",
  })) as Record<string, unknown>;
  return conn.id as string;
}

async function seedPair() {
  const conn1 = await seedConnection("conn1", 1);
  const conn2 = await seedConnection("conn2", 2);
  return { conn1, conn2 };
}

async function enableLockoutAndCooldown() {
  await settingsDb.updateSettings({
    modelLockout: { enabled: true, baseCooldownMs: 120000 },
    resilienceSettings: { providerCooldown: { enabled: true } },
  });
}

/** Step i is pinned to connection ids[i] through its step allowlist. */
async function comboOf(name: string, ids: string[], config?: Record<string, unknown>) {
  await createCombo({
    name,
    strategy: "priority",
    models: ids.map((id) => ({ kind: "model", model: MODEL, allowedConnectionIds: [id] })),
    ...(config ? { config } : {}),
  });
}

function embeddingResponse(): Response {
  return new Response(
    JSON.stringify({
      data: [{ object: "embedding", embedding: [0.1, 0.2, 0.3], index: 0 }],
      usage: { prompt_tokens: 3, total_tokens: 3 },
    }),
    { status: 200, headers: { "content-type": "application/json" } }
  );
}

const ok: Plan = async () => embeddingResponse();

function abortError(): DOMException {
  return new DOMException("This operation was aborted", "AbortError");
}

/** Reject like undici fetch: with the signal's reason (string reasons stay raw strings). */
function rejectOnAbort<T>(signal: AbortSignal | null): Promise<T> {
  return new Promise<T>((_, reject) => {
    const fail = () => reject(signal?.reason ?? abortError());
    if (signal?.aborted) return fail();
    signal?.addEventListener("abort", fail, { once: true });
  });
}

const hangUntilAbort: Plan = (call) => rejectOnAbort<Response>(call.signal);

/** Headers arrive at once; the body read waits for `bodyDelayMs` or rejects on abort. */
function slowBody(bodyDelayMs?: number): Plan {
  return async (call) => {
    const body = rejectOnAbort<Record<string, unknown>>(call.signal).catch(() => {
      throw abortError();
    });
    const delayed =
      bodyDelayMs === undefined
        ? body
        : Promise.race([
            body,
            new Promise<Record<string, unknown>>((resolve) =>
              setTimeout(
                () =>
                  resolve({
                    data: [{ object: "embedding", embedding: [0.4, 0.5, 0.6], index: 0 }],
                    usage: { prompt_tokens: 3, total_tokens: 3 },
                  }),
                bodyDelayMs
              )
            ),
          ]);
    return {
      ok: true,
      status: 200,
      headers: new Headers({ "content-type": "application/json" }),
      json: () => delayed,
      text: async () => JSON.stringify(await delayed),
    } as unknown as Response;
  };
}

/** Mock upstream fetch; `byKey` maps a connection key (key-<name>) to its plan. */
function mockUpstream(byKey: Record<string, Plan> = {}, fallback: Plan = ok) {
  const calls: UpstreamCall[] = [];
  let notifyFirstCall: () => void = () => {};
  const firstCall = new Promise<void>((resolve) => {
    notifyFirstCall = resolve;
  });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    const auth = new Headers(init?.headers).get("authorization") || "";
    const call = { url, key: auth.replace(/^Bearer\s+/i, ""), signal: init?.signal ?? null };
    calls.push(call);
    notifyFirstCall();
    return (byKey[call.key] ?? fallback)(call);
  }) as typeof fetch;
  return {
    calls,
    firstCall,
    keys: () => calls.map((c) => c.key),
    restore: () => {
      globalThis.fetch = originalFetch;
    },
  };
}

type Upstream = ReturnType<typeof mockUpstream>;

async function withUpstream(
  byKey: Record<string, Plan>,
  run: (upstream: Upstream) => Promise<void>
): Promise<void> {
  const upstream = mockUpstream(byKey);
  try {
    await run(upstream);
  } finally {
    upstream.restore();
  }
}

function postEmbeddings(body: Record<string, unknown>, signal?: AbortSignal): Promise<Response> {
  return embeddingsRoute.POST(
    new Request("http://localhost/v1/embeddings", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      ...(signal ? { signal } : {}),
    }),
    {}
  );
}

/** POST, wait for the first upstream fetch, then abort the client request. */
async function postAndAbortMidFlight(
  model: string,
  upstream: Upstream,
  reason?: unknown
): Promise<Response> {
  const ac = new AbortController();
  const pending = postEmbeddings({ model, input: "cancel me" }, ac.signal);
  await upstream.firstCall;
  await new Promise((resolve) => setTimeout(resolve, 10));
  if (reason === undefined) ac.abort();
  else ac.abort(reason);
  return pending;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function rowsWhere(
  predicate: (row: CallLogRow) => boolean,
  count: number,
  label: string
): Promise<CallLogRow[]> {
  const deadline = Date.now() + 4000;
  for (;;) {
    const rows = (await callLogs.getCallLogs({ limit: 500 }))
      .filter(predicate)
      .sort((a: CallLogRow, b: CallLogRow) => a.timestamp.localeCompare(b.timestamp));
    if (rows.length >= count) return rows;
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${label}`);
    await sleep(25);
  }
}

function usageRows(): Array<{ provider: string; status: string; success: number; conn: string }> {
  return core
    .getDbInstance()
    .prepare(
      `SELECT provider, status, success, connection_id AS conn FROM usage_history ORDER BY id`
    )
    .all() as Array<{ provider: string; status: string; success: number; conn: string }>;
}

/** Let fire-and-forget usage writes land, then return every failure row. */
async function failureUsageRows() {
  await sleep(150);
  return usageRows().filter((row) => row.success === 0);
}

function assertNoLockoutOrCooldown(connectionId: string, label: string) {
  assert.equal(
    getModelLockoutInfo("mistral", connectionId, RAW_MODEL),
    null,
    `${label}: the aborted model must not be locked out`
  );
  assert.deepEqual(getAllModelLockouts(), [], `${label}: no model lockout may be recorded`);
  assert.equal(isProviderInCooldown("mistral", connectionId), false, `${label}: no cooldown`);
  assert.equal(getCooldownEntryCount(), 0, `${label}: no provider cooldown entry`);
}

function assertCorrelation(res: Response): string {
  const correlationId = res.headers.get("X-Correlation-Id");
  assert.match(correlationId || "", UUID_RE, "response must carry X-Correlation-Id");
  return correlationId as string;
}

/** A follow-up healthy client must be served by step 1 / conn1 (no lockout, no skip). */
async function assertHealthyFollowUp(model: string, conn1: string) {
  await withUpstream({}, async (upstream) => {
    const res = await postEmbeddings({ model, input: "client B" });
    assert.equal(res.status, 200, `client B must not be locked out, got ${res.status}`);
    assert.equal(res.headers.get("X-OmniRoute-Selected-Connection-Id"), conn1);
    assert.deepEqual(upstream.keys(), ["key-conn1"], "client B must be served by step 1");
  });
}

function directHandle(signal: AbortSignal, connectionId: string) {
  const correlationId = randomUUID();
  const result = handleEmbedding({
    body: { model: MODEL, input: "direct" },
    credentials: { apiKey: "key-conn1" },
    connectionId,
    signal,
    correlationId,
    comboName: "direct-combo",
    comboStepId: "step-direct",
  });
  return { correlationId, result };
}

// ─── 1. Client cancel mid-fetch on a single-step combo ──────────────────────────

test("client cancel mid-fetch returns 499 without lockout, cooldown or failure usage", async () => {
  const { conn1 } = await seedPair();
  await enableLockoutAndCooldown();
  await comboOf("abort-single", [conn1]);
  await withUpstream({ "key-conn1": hangUntilAbort }, async (upstream) => {
    const res = await postAndAbortMidFlight("abort-single", upstream);
    assert.equal(res.status, 499, `expected 499, got ${res.status}`);
    const correlationId = assertCorrelation(res);

    const rows = await rowsWhere((r) => r.correlationId === correlationId, 1, "aborted row");
    await sleep(100);
    const allRows = (await callLogs.getCallLogs({ limit: 500 })).filter(
      (r: CallLogRow) => r.correlationId === correlationId
    );
    assert.equal(allRows.length, 1, "exactly one call_logs row (no terminal rejection row)");
    const [row] = rows;
    assert.equal(row.status, 499);
    assert.equal(row.error, "Request aborted");
    assert.equal(row.comboName, "abort-single");
    assert.ok(row.comboStepId && row.comboExecutionKey, "combo step metadata must be kept");
    assert.equal(row.connectionId, conn1);
    assert.deepEqual(await failureUsageRows(), [], "an abort is not a usage failure");
    assertNoLockoutOrCooldown(conn1, "single-step cancel");
  });
  await assertHealthyFollowUp("abort-single", conn1);
});

// ─── 2. Client cancel mid-step-1 on a two-step combo ────────────────────────────

test("client cancel during step 1 never dispatches step 2 and keeps step 1 healthy", async () => {
  const { conn1, conn2 } = await seedPair();
  await enableLockoutAndCooldown();
  await comboOf("abort-two-step", [conn1, conn2]);
  await withUpstream({ "key-conn1": hangUntilAbort }, async (upstream) => {
    const res = await postAndAbortMidFlight("abort-two-step", upstream);
    assert.equal(res.status, 499, `expected 499, got ${res.status}`);
    assertCorrelation(res);
    await sleep(50);
    assert.deepEqual(upstream.keys(), ["key-conn1"], "step 2 must not be dispatched");
    assert.deepEqual(await failureUsageRows(), []);
    assertNoLockoutOrCooldown(conn1, "two-step cancel");
  });
  await assertHealthyFollowUp("abort-two-step", conn1);
});

// ─── 3. Client cancel during the body read ──────────────────────────────────────

test("client cancel during response.json() is a 499, not a 502", async () => {
  const { conn1 } = await seedPair();
  await enableLockoutAndCooldown();
  await comboOf("abort-body", [conn1]);
  await withUpstream({ "key-conn1": slowBody() }, async (upstream) => {
    const res = await postAndAbortMidFlight("abort-body", upstream);
    assert.equal(res.status, 499, `expected 499, got ${res.status}`);
    const correlationId = assertCorrelation(res);
    const [row] = await rowsWhere((r) => r.correlationId === correlationId, 1, "body row");
    assert.equal(row.status, 499);
    assert.equal(row.error, "Request aborted");
    assert.deepEqual(await failureUsageRows(), []);
    assertNoLockoutOrCooldown(conn1, "body-read cancel");
  });
  await assertHealthyFollowUp("abort-body", conn1);
});

// ─── 4. Non-Error abort reasons and pre-aborted signals ─────────────────────────

test("a raw string abort reason mid-flight returns 499 without reading err.message", async () => {
  const { conn1 } = await seedPair();
  await enableLockoutAndCooldown();
  await comboOf("abort-string", [conn1]);
  await withUpstream({ "key-conn1": hangUntilAbort }, async (upstream) => {
    const res = await postAndAbortMidFlight("abort-string", upstream, "client-cancel");
    assert.equal(res.status, 499, `expected 499, got ${res.status}`);
    const correlationId = assertCorrelation(res);
    const [row] = await rowsWhere((r) => r.correlationId === correlationId, 1, "string row");
    assert.equal(row.status, 499);
    assert.equal(row.error, "Request aborted");
    assert.deepEqual(await failureUsageRows(), []);
    assertNoLockoutOrCooldown(conn1, "string reason");
  });
});

test("a pre-aborted client request returns 499 before any upstream fetch", async () => {
  const { conn1 } = await seedPair();
  await enableLockoutAndCooldown();
  await comboOf("abort-pre", [conn1]);
  await withUpstream({ "key-conn1": hangUntilAbort }, async (upstream) => {
    const ac = new AbortController();
    ac.abort("client-cancel");
    const res = await postEmbeddings({ model: "abort-pre", input: "too late" }, ac.signal);
    assert.equal(res.status, 499, `expected 499, got ${res.status}`);
    assertCorrelation(res);
    assert.equal(upstream.calls.length, 0, "no upstream fetch for a pre-aborted request");
    await sleep(150);
    assert.deepEqual(usageRows(), [], "no usage_history row for a pre-aborted request");
    assertNoLockoutOrCooldown(conn1, "pre-aborted");
  });
});

test("handleEmbedding with a pre-aborted signal skips fetch and logs 499", async () => {
  const conn1 = await seedConnection("conn1", 1);
  await withUpstream({ "key-conn1": hangUntilAbort }, async (upstream) => {
    const ac = new AbortController();
    ac.abort("client-cancel");
    const { correlationId, result } = directHandle(ac.signal, conn1);
    assert.deepEqual(await result, { success: false, status: 499, error: "Request aborted" });
    assert.equal(upstream.calls.length, 0, "no upstream fetch for a pre-aborted signal");
    const [row] = await rowsWhere((r) => r.correlationId === correlationId, 1, "pre row");
    assert.equal(row.status, 499);
    assert.equal(row.error, "Request aborted");
  });
});

// ─── 5. Hedge cancellation and OmniRoute combo timeouts ─────────────────────────

const LOCAL_ABORTS = [
  ["hedge cancellation", COMBO_HEDGE_CANCELLED_REASON, 499, "Request aborted"],
  ["combo per-model timeout", COMBO_PER_MODEL_TIMEOUT_REASON, 504, "Combo target timeout"],
  ["combo global timeout", COMBO_GLOBAL_TIMEOUT_REASON, 504, "Combo global timeout"],
] as const;

for (const [label, reason, logStatus, logError] of LOCAL_ABORTS) {
  test(`handleEmbedding: ${label} logs ${logStatus} and returns 499`, async () => {
    const conn1 = await seedConnection("conn1", 1);
    await withUpstream({ "key-conn1": hangUntilAbort }, async (upstream) => {
      const ac = new AbortController();
      const { correlationId, result } = directHandle(ac.signal, conn1);
      await upstream.firstCall;
      ac.abort(new Error(reason));
      assert.deepEqual(await result, { success: false, status: 499, error: "Request aborted" });
      const [row] = await rowsWhere((r) => r.correlationId === correlationId, 1, label);
      assert.equal(row.status, logStatus);
      assert.equal(row.error, logError);
      assert.equal(row.comboName, "direct-combo");
    });
  });

  test(`createEmbeddingResponse: ${label} returns 499 without a failure usage row`, async () => {
    const conn1 = await seedConnection("conn1", 1);
    await withUpstream({ "key-conn1": hangUntilAbort }, async (upstream) => {
      const ac = new AbortController();
      const pending = createEmbeddingResponse(
        { model: MODEL, input: "combo target" },
        { isCombo: true, comboName: "svc-combo", signal: ac.signal, correlationId: randomUUID() }
      );
      await upstream.firstCall;
      ac.abort(new Error(reason));
      const res = await pending;
      assert.equal(res.status, 499, `expected 499, got ${res.status}`);
      assert.equal(res.headers.get("X-OmniRoute-Selected-Connection-Id"), conn1);
      assert.deepEqual(await failureUsageRows(), [], "a local abort is not a usage failure");
      assertNoLockoutOrCooldown(conn1, label);
    });
  });
}

test("combo target timeout yields a typed 504 attributed to step 1 and fails over", async () => {
  const { conn1, conn2 } = await seedPair();
  await comboOf("abort-timeout", [conn1, conn2], { targetTimeoutMs: 200, maxRetries: 0 });
  await withUpstream({ "key-conn1": hangUntilAbort }, async (upstream) => {
    const ac = new AbortController();
    const res = await postEmbeddings({ model: "abort-timeout", input: "slow" }, ac.signal);
    assert.equal(res.status, 200, `step 2 must win after the step 1 timeout, got ${res.status}`);
    assert.equal(res.headers.get("X-OmniRoute-Selected-Connection-Id"), conn2);
    assert.deepEqual(upstream.keys(), ["key-conn1", "key-conn2"]);
    const correlationId = assertCorrelation(res);
    assert.ok(
      isConnectionTimeoutDemoted(conn1, 1),
      "the runner's 504 must be attributed to the stalled conn1 (selected-connection record)"
    );
    const rows = await rowsWhere((r) => r.correlationId === correlationId, 2, "timeout rows");
    const stalled = rows.find((r) => r.connectionId === conn1);
    const winner = rows.find((r) => r.connectionId === conn2);
    assert.equal(stalled?.status, 504, "step 1 must log the combo timeout, not a 502");
    assert.equal(stalled?.error, "Combo target timeout");
    assert.equal(winner?.status, 200);
    assert.equal(winner?.comboName, "abort-timeout");
    const failures = await failureUsageRows();
    assert.ok(
      failures.every((r) => r.status !== "502"),
      `no untyped 502 usage row: ${JSON.stringify(failures)}`
    );
  });
});

test("response headers disarm the combo startup timeout before a slow body read", async () => {
  const { conn1, conn2 } = await seedPair();
  await comboOf("abort-disarm", [conn1, conn2], { targetTimeoutMs: 150, maxRetries: 0 });
  await withUpstream({ "key-conn1": slowBody(400) }, async (upstream) => {
    const ac = new AbortController();
    const res = await postEmbeddings({ model: "abort-disarm", input: "slow body" }, ac.signal);
    assert.equal(res.status, 200);
    assert.equal(
      res.headers.get("X-OmniRoute-Selected-Connection-Id"),
      conn1,
      "headers arrived in time, so step 1 must not be cut off by the startup timer"
    );
    assert.deepEqual(upstream.keys(), ["key-conn1"]);
  });
});

// ─── 6. Control: a genuine upstream network error is still a 502 failover ───────

test("a genuine ECONNREFUSED on step 1 stays a 502 failure and fails over to step 2", async () => {
  const { conn1, conn2 } = await seedPair();
  await enableLockoutAndCooldown();
  await comboOf("abort-control", [conn1, conn2]);
  const refused: Plan = async () => {
    throw new TypeError("fetch failed: connect ECONNREFUSED");
  };
  await withUpstream({ "key-conn1": refused }, async (upstream) => {
    const ac = new AbortController();
    const res = await postEmbeddings({ model: "abort-control", input: "refused" }, ac.signal);
    assert.equal(res.status, 200, `step 2 must win, got ${res.status}`);
    assert.equal(res.headers.get("X-OmniRoute-Selected-Connection-Id"), conn2);
    assert.ok(upstream.keys().includes("key-conn2"));
    const correlationId = assertCorrelation(res);
    const rows = await rowsWhere((r) => r.correlationId === correlationId, 2, "control rows");
    const failed = rows.find((r) => r.connectionId === conn1);
    const winner = rows.find((r) => r.connectionId === conn2);
    assert.equal(failed?.status, 502);
    assert.match(failed?.error || "", /ECONNREFUSED/);
    assert.equal(winner?.status, 200);
    for (const row of [failed, winner]) assert.equal(row?.comboName, "abort-control");
    const failures = await failureUsageRows();
    assert.ok(
      failures.some((r) => r.status === "502" && r.conn === conn1),
      `the genuine failure must reach usage_history: ${JSON.stringify(failures)}`
    );
    assert.ok(
      getModelLockoutInfo("mistral", conn1, RAW_MODEL),
      "a genuine 502 must still lock the failing model out"
    );
  });
});

// ─── 7. Embedding successes clear connection timeout strikes (Codex round 3 [P2]) ─

const STALL_CONFIG = { targetTimeoutMs: 120, maxRetries: 0 };

function postProviderEmbeddings(body: Record<string, unknown>): Promise<Response> {
  return providerEmbeddingsRoute.POST(
    new Request("http://localhost/v1/providers/mistral/embeddings", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ provider: "mistral" }) }
  );
}

function failWith(status: number): Plan {
  return async () =>
    new Response(JSON.stringify({ error: { message: `upstream ${status}` } }), {
      status,
      headers: { "content-type": "application/json" },
    });
}

/** One request on a two-step combo whose step 1 (conn1) stalls past its startup timeout. */
async function stallConn1(combo: string, conn2: string) {
  await withUpstream({ "key-conn1": hangUntilAbort }, async (upstream) => {
    const res = await postEmbeddings({ model: combo, input: "stall" });
    assert.equal(res.status, 200, `step 2 must win after the conn1 stall, got ${res.status}`);
    assert.equal(res.headers.get("X-OmniRoute-Selected-Connection-Id"), conn2);
    assert.deepEqual(upstream.keys(), ["key-conn1", "key-conn2"]);
  });
}

/** Seed conn1/conn2 and record `strikes` consecutive conn1 startup timeouts. */
async function seedStruckConn1(strikes: number) {
  const { conn1, conn2 } = await seedPair();
  await comboOf("strike-combo", [conn1, conn2], STALL_CONFIG);
  for (let i = 0; i < strikes; i++) await stallConn1("strike-combo", conn2);
  assert.equal(isConnectionTimeoutDemoted(conn1, strikes), true, `${strikes} strike(s) recorded`);
  return { conn1, conn2 };
}

async function sendHealthy(send: () => Promise<Response>, conn1: string, header: boolean) {
  await withUpstream({}, async (upstream) => {
    const res = await send();
    assert.equal(res.status, 200, `healthy request must succeed, got ${res.status}`);
    if (header) assert.equal(res.headers.get("X-OmniRoute-Selected-Connection-Id"), conn1);
    assert.deepEqual(upstream.keys(), ["key-conn1"], "the healthy request must hit conn1");
  });
}

function assertStrikesCleared(conn1: string, label: string) {
  assert.equal(isConnectionTimeoutDemoted(conn1, 1), false, `${label}: strikes must be cleared`);
  assert.equal(isConnectionTimeoutDemoted(conn1, 2), false, `${label}: conn1 must not be demoted`);
}

test("a healthy combo success between two conn1 stalls resets strike 1 (no demotion)", async () => {
  const { conn1, conn2 } = await seedStruckConn1(1);
  assert.equal(isConnectionTimeoutDemoted(conn1, 2), false);
  await sendHealthy(() => postEmbeddings({ model: "strike-combo", input: "healthy" }), conn1, true);
  assertStrikesCleared(conn1, "interleaved success");
  await stallConn1("strike-combo", conn2);
  assert.equal(isConnectionTimeoutDemoted(conn1, 1), true, "the new stall is strike 1");
  assert.equal(
    isConnectionTimeoutDemoted(conn1, 2),
    false,
    "non-consecutive stalls must not demote conn1"
  );
});

const RECOVERY_PATHS = [
  ["combo POST /v1/embeddings", true, "recover-combo"],
  ["direct POST /v1/embeddings", true, MODEL],
  ["POST /v1/providers/[provider]/embeddings", false, RAW_MODEL],
] as const;

for (const [label, header, model] of RECOVERY_PATHS) {
  test(`a healthy ${label} success clears a demoted conn1`, async () => {
    const { conn1 } = await seedStruckConn1(2);
    if (model === "recover-combo") await comboOf(model, [conn1]);
    const send = header
      ? () => postEmbeddings({ model, input: `recover ${label}` })
      : () => postProviderEmbeddings({ model, input: `recover ${label}` });
    await sendHealthy(send, conn1, header);
    assertStrikesCleared(conn1, label);
  });
}

const FAILED_PATHS = [
  ["502 on direct POST /v1/embeddings", 502, () => postEmbeddings({ model: MODEL, input: "x" })],
  [
    "429 on POST /v1/providers/[provider]/embeddings",
    429,
    () => postProviderEmbeddings({ model: RAW_MODEL, input: "x" }),
  ],
] as const;

for (const [label, status, send] of FAILED_PATHS) {
  for (const strikes of [1, 2]) {
    test(`control: a ${label} keeps ${strikes} conn1 timeout strike(s)`, async () => {
      const { conn1 } = await seedStruckConn1(strikes);
      await withUpstream({ "key-conn1": failWith(status) }, async (upstream) => {
        const res = await send();
        assert.equal(res.status, status, `expected ${status}, got ${res.status}`);
        assert.equal(upstream.keys()[0], "key-conn1", "the failing request must hit conn1");
      });
      assert.equal(isConnectionTimeoutDemoted(conn1, 1), true, "a failure must not clear strikes");
      assert.equal(isConnectionTimeoutDemoted(conn1, 2), strikes === 2);
    });
  }
}
