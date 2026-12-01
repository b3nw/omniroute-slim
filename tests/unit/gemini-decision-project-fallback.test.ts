/**
 * #20079 — Gemini Decision 1 account workflow (ported for #39).
 *
 * The upstream PR monkey-patched `globalThis.fetch`, which the guarded decision transport
 * (safeOutboundFetch → getOriginalFetch) never calls, so its CI test sent real requests to
 * Google with a dummy key. The Google call is injected here through
 * `GeminiDecisionWorkflowDeps.fetchImpl`, and the pre-dispatch quota through `deps.quota`.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { GeminiDecisionWorkflowDeps } from "../../open-sse/handlers/geminiDecisionWorkflow.ts";

// The quota tracker persists its counters: keep them out of any real data dir.
const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-gemini-decision-"));
process.env.DATA_DIR = TEST_DATA_DIR;

const { handleGeminiDecisionRequest } =
  await import("../../open-sse/handlers/geminiDecisionWorkflow.ts");
const { geminiDecisionQuota } = await import("../../open-sse/handlers/geminiDecisionQuota.ts");
const { getTrustedGeminiPreDispatchResponse } =
  await import("../../open-sse/services/geminiQuotaSelfHeal.ts");
const { checkGeminiPreDispatchLimit, resetCounters } =
  await import("../../open-sse/services/geminiRateLimitTracker.ts");
const core = await import("../../src/lib/db/core.ts");

test.after(() => {
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const BODY = {
  model: "gemini/gemini-decision-1",
  input: "Check this",
  questions: { valid: { type: "noul", instructions: "Is it valid?" } },
};
const SUCCESS = {
  answers: { valid: { type: "noul", noul: 1 } },
  usage: { total_input_tokens: 11, total_output_tokens: 2 },
};

type Account = Record<string, unknown> & { id: string; apiKey: string };

function workflowDeps(
  accounts: Account[],
  fetchImpl: typeof fetch,
  overrides: Partial<GeminiDecisionWorkflowDeps> = {}
) {
  const log = {
    exclusions: [] as string[][],
    marked: [] as string[],
    recovered: [] as unknown[],
    reserved: [] as string[],
    settled: [] as Array<[string, number, boolean]>,
  };
  const deps: GeminiDecisionWorkflowDeps = {
    select: async (allowed, excluded) => {
      log.exclusions.push([...excluded]);
      return (
        accounts.find(
          (account) =>
            !excluded.includes(account.id) && (allowed === null || allowed.includes(account.id))
        ) ?? null
      );
    },
    unusable: () => null,
    getConnections: async () => accounts,
    markUnavailable: async (account) => {
      log.marked.push(account.connectionId!);
    },
    clearRecovered: async (_account, expectedState) => {
      log.recovered.push(expectedState);
    },
    logAttempt: () => undefined,
    decorateSuccessHeaders: (headers, _body, _duration, costUsd) => {
      headers.set("x-test-decision", "ok");
      headers.set("x-test-cost", String(costUsd));
    },
    fetchImpl,
    quota: {
      reserve: (credentials) => {
        log.reserved.push(String(credentials.connectionId));
        return { reservation: null, rejection: null, trusted: null };
      },
      settle: (result, credentials) => {
        log.settled.push([String(credentials.connectionId), result.status, result.dispatched]);
      },
    },
    ...overrides,
  };
  return { deps, log };
}

function googleStub(handler: (key: string) => Response) {
  const keys: string[] = [];
  const fetchImpl = (async (_url: RequestInfo | URL, init?: RequestInit) => {
    const key = new Headers(init?.headers).get("x-goog-api-key")!;
    keys.push(key);
    return handler(key);
  }) as typeof fetch;
  return { keys, fetchImpl };
}

test("a project-scoped 429 skips sibling keys and retries a healthy project", async () => {
  const accounts: Account[] = [
    {
      id: "a",
      connectionId: "a",
      projectId: "limited-project",
      apiKey: "key-a",
      testStatus: "valid",
      lastErrorAt: null,
      rateLimitedUntil: null,
    },
    { id: "b", connectionId: "b", projectId: "limited-project", apiKey: "key-b" },
    { id: "c", connectionId: "c", projectId: "healthy-project", apiKey: "key-c" },
  ];
  const google = googleStub((key) => {
    if (key === "key-b") throw new Error("Sibling project key must be excluded");
    if (key === "key-a") {
      return Response.json(
        { error: { code: 429, message: "Quota exceeded" } },
        { status: 429, headers: { "Retry-After": "8" } }
      );
    }
    return Response.json(SUCCESS);
  });
  const { deps, log } = workflowDeps(accounts, google.fetchImpl);
  const metered: string[] = [];

  const response = await handleGeminiDecisionRequest(
    BODY,
    ["a", "b", "c"],
    new AbortController().signal,
    async (usage) => {
      metered.push(`${usage.connectionId}:${usage.inputTokens}:${usage.outputTokens}`);
      return 0.25;
    },
    deps
  );
  assert.equal(response.status, 200, await response.clone().text());
  assert.equal(response.headers.get("x-omniroute-decisions-attempts"), "2");
  assert.equal(response.headers.get("x-test-decision"), "ok");
  assert.equal(response.headers.get("x-test-cost"), "0.25");
  assert.deepEqual(google.keys, ["key-a", "key-c"], "no live Google call, no sibling key");
  assert.deepEqual(log.marked, ["a"]);
  assert.ok(log.exclusions[1].includes("b"), "all sibling keys are excluded after the project 429");
  assert.deepEqual(metered, ["c:11:2"]);
  assert.deepEqual(log.reserved, ["a", "c"]);
  assert.deepEqual(log.settled, [
    ["a", 429, true],
    ["c", 200, true],
  ]);
  assert.deepEqual(log.recovered, [
    { testStatus: null, lastErrorAt: null, rateLimitedUntil: null },
  ]);
});

test("a non-retryable upstream status stops without cooling the connection", async () => {
  const accounts: Account[] = [
    { id: "a", connectionId: "a", apiKey: "key-a" },
    { id: "b", connectionId: "b", apiKey: "key-b" },
  ];
  const google = googleStub(() =>
    Response.json({ error: { message: "Invalid question" } }, { status: 400 })
  );
  const { deps, log } = workflowDeps(accounts, google.fetchImpl);
  const response = await handleGeminiDecisionRequest(
    BODY,
    null,
    new AbortController().signal,
    async () => 0,
    deps
  );
  assert.equal(response.status, 400);
  assert.match(await response.text(), /Invalid question/);
  assert.deepEqual(google.keys, ["key-a"]);
  assert.deepEqual(log.marked, []);
});

/** Google sends the headers, then the body stalls. */
const stalledGoogle = () =>
  googleStub(() => new Response(new ReadableStream<Uint8Array>({ start() {} }), { status: 200 }));

test("a timeout after the headers answers 504 without a cooldown or a sibling retry", async (t) => {
  const accounts: Account[] = [
    { id: "a", connectionId: "a", apiKey: "key-a" },
    { id: "b", connectionId: "b", apiKey: "key-b" },
  ];
  const google = stalledGoogle();
  const { deps, log } = workflowDeps(accounts, google.fetchImpl);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pending = handleGeminiDecisionRequest(
    BODY,
    null,
    new AbortController().signal,
    async () => 0,
    deps
  );
  // Let the attempt reach the stalled body read, then expire its 20 s attempt timeout.
  for (let i = 0; i < 20 && google.keys.length === 0; i++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(20_000);
  const response = await pending;
  assert.equal(response.status, 504, await response.clone().text());
  assert.deepEqual(google.keys, ["key-a"], "a timeout is not retried on a sibling key");
  assert.deepEqual(log.marked, [], "a timeout never cools the connection");
});

test("a client cancellation after the headers answers 499 without a cooldown", async () => {
  const accounts: Account[] = [
    { id: "a", connectionId: "a", apiKey: "key-a" },
    { id: "b", connectionId: "b", apiKey: "key-b" },
  ];
  const google = stalledGoogle();
  const { deps, log } = workflowDeps(accounts, google.fetchImpl);
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 20);
  const response = await handleGeminiDecisionRequest(
    BODY,
    null,
    controller.signal,
    async () => 0,
    deps
  );
  assert.equal(response.status, 499);
  assert.deepEqual(google.keys, ["key-a"]);
  assert.deepEqual(log.marked, []);
});

test("the env key is never cooled down and an empty pool answers 503", async () => {
  const env: Account[] = [{ id: "env", connectionId: "env:GEMINI_API_KEY", apiKey: "env-key" }];
  const google = googleStub(() => new Response("busy", { status: 503 }));
  const { deps, log } = workflowDeps(env, google.fetchImpl);
  const failed = await handleGeminiDecisionRequest(
    BODY,
    null,
    new AbortController().signal,
    async () => 0,
    deps
  );
  assert.equal(failed.status, 503);
  assert.deepEqual(log.marked, [], "the synthetic env connection has no row to cool down");

  const empty = workflowDeps([], google.fetchImpl);
  const none = await handleGeminiDecisionRequest(
    BODY,
    null,
    new AbortController().signal,
    async () => 0,
    empty.deps
  );
  assert.equal(none.status, 503);
  assert.match(await none.text(), /No eligible Gemini credentials/);
});

test("a local pre-dispatch 429 rotates to a sibling key without a cooldown or upstream call", async () => {
  const accounts: Account[] = [
    { id: "a", connectionId: "a", apiKey: "key-a" },
    { id: "b", connectionId: "b", apiKey: "key-b" },
  ];
  const google = googleStub(() => Response.json(SUCCESS));
  const { deps, log } = workflowDeps(accounts, google.fetchImpl, {
    quota: {
      reserve: (credentials) =>
        credentials.connectionId === "a"
          ? {
              reservation: null,
              rejection: {
                status: 429,
                body: { error: { message: "local RPM", code: "GEMINI_RPM_EXHAUSTED" } },
                headers: new Headers({ "Retry-After": "7" }),
                latencyMs: 0,
                timedOut: false,
                transportError: "local RPM",
                dispatched: false,
              },
              trusted: { code: "GEMINI_RPM_EXHAUSTED", bucket: "rpm", retryAfterMs: 7000 },
            }
          : { reservation: null, rejection: null, trusted: null },
      settle: () => undefined,
    },
  });
  const ok = await handleGeminiDecisionRequest(
    BODY,
    null,
    new AbortController().signal,
    async () => 0,
    deps
  );
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get("x-omniroute-decisions-attempts"), "1");
  assert.deepEqual(google.keys, ["key-b"], "the locally refused key never reaches Google");
  assert.deepEqual(log.marked, [], "a local refusal never cools the connection");

  // Every key refused locally: the client sees the trusted local 429.
  const allLocal = workflowDeps([accounts[0]], google.fetchImpl, { quota: deps.quota });
  google.keys.length = 0;
  const refused = await handleGeminiDecisionRequest(
    BODY,
    null,
    new AbortController().signal,
    async () => 0,
    allLocal.deps
  );
  assert.equal(refused.status, 429);
  assert.equal(refused.headers.get("retry-after"), "7");
  assert.equal(getTrustedGeminiPreDispatchResponse(refused)?.code, "GEMINI_RPM_EXHAUSTED");
  assert.deepEqual(google.keys, []);
});

test("Slim's Gemini quota: a pre-send abort releases the reserved RPM slot", async () => {
  resetCounters();
  const credentials = {
    connectionId: "conn-quota-release",
    apiKey: "k",
    rateLimitOverrides: { rpm: 1 },
  };
  const first = geminiDecisionQuota.reserve(credentials);
  assert.equal(first.rejection, null);
  assert.ok(first.reservation, "a reservation is held for the attempt");
  const second = geminiDecisionQuota.reserve(credentials);
  assert.equal(second.rejection?.status, 429, "RPM=1 is exhausted while the slot is held");
  assert.ok(second.trusted, "the local refusal carries trusted provenance");

  geminiDecisionQuota.settle(
    {
      status: 499,
      body: null,
      headers: new Headers(),
      latencyMs: 0,
      timedOut: false,
      transportError: "Client request cancelled",
      dispatched: false,
    },
    credentials,
    first.reservation
  );
  const check = checkGeminiPreDispatchLimit("gemini-decision-1", {
    connectionId: credentials.connectionId,
    rateLimitOverrides: credentials.rateLimitOverrides,
  });
  assert.equal(check.allowed, true, "the unsent attempt gave its slot back");
  resetCounters();
});

test("an aborted client request is answered 499 and its reservation released", async () => {
  resetCounters();
  const accounts: Account[] = [
    { id: "q", connectionId: "conn-quota-abort", apiKey: "key-q", rateLimitOverrides: { rpm: 1 } },
  ];
  const controller = new AbortController();
  const google = googleStub(() => Response.json(SUCCESS));
  const { deps } = workflowDeps(accounts, google.fetchImpl, {
    quota: {
      reserve: (credentials) => {
        const held = geminiDecisionQuota.reserve(credentials);
        controller.abort(); // the client goes away after the slot is reserved, before sending
        return held;
      },
      settle: geminiDecisionQuota.settle,
    },
  });
  const response = await handleGeminiDecisionRequest(
    BODY,
    null,
    controller.signal,
    async () => 0,
    deps
  );
  assert.equal(response.status, 499);
  assert.deepEqual(google.keys, [], "nothing reached Google");
  const check = checkGeminiPreDispatchLimit("gemini-decision-1", {
    connectionId: "conn-quota-abort",
    rateLimitOverrides: { rpm: 1 },
  });
  assert.equal(check.allowed, true);
  resetCounters();
});
