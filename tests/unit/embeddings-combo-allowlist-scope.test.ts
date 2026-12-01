/**
 * /v1/embeddings connection-scope regressions (Codex round 1 [P1]).
 *
 * A combo target intersects the API key's `allowedConnections` with the step's
 * `allowedConnectionIds`. A disjoint pair produced `[]` (deny-all), but the recursive
 * createEmbeddingResponse re-normalized `[]` to `null` (unrestricted) and dispatched
 * upstream through a connection neither allowlist permits. These tests pin the
 * fail-closed contract for every sibling cell: disjoint step allowlists, synced
 * endpoint routes, pinned connections, and keyless local/LAN providers — plus the
 * overlapping and unrestricted-key controls that must keep working.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-embed-allow-scope-"));
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.DISABLE_SQLITE_AUTO_BACKUP = "true";
process.env.API_KEY_SECRET = process.env.API_KEY_SECRET || "embed-allow-scope-secret";

const core = await import("../../src/lib/db/core.ts");
const providersDb = await import("../../src/lib/db/providers.ts");
const apiKeysDb = await import("../../src/lib/db/apiKeys.ts");
const { createCombo } = await import("../../src/lib/db/combos.ts");
const { createProviderNode } = await import("../../src/lib/db/providers/nodes.ts");
const { replaceSyncedAvailableModelsForConnection } = await import("../../src/lib/db/models.ts");
const callLogs = await import("../../src/lib/usage/callLogs.ts");
const { createEmbeddingResponse } = await import("../../src/lib/embeddings/service.ts");
const embeddingsRoute = await import("../../src/app/api/v1/embeddings/route.ts");

const MODEL = "mistral/mistral-embed";
const SYNCED_MODEL = "ollama-local/custom-embed-v1";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type CallLogRow = Awaited<ReturnType<typeof callLogs.getCallLogs>>[number];
type UpstreamCall = { url: string; key: string };

function resetStorage() {
  core.resetDbInstance();
  apiKeysDb.resetApiKeyState();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  fs.mkdirSync(TEST_DATA_DIR, { recursive: true });
}

test.beforeEach(() => {
  resetStorage();
});

test.after(() => {
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

async function seedConnection(
  provider: string,
  name: string,
  priority: number,
  extra: Record<string, unknown> = {}
): Promise<string> {
  const conn = (await providersDb.createProviderConnection({
    provider,
    authType: "apikey",
    name,
    apiKey: `key-${name}`,
    priority,
    isActive: true,
    testStatus: "active",
    ...extra,
  })) as Record<string, unknown>;
  return conn.id as string;
}

/** connB (priority 1, unauthorized) wins an unrestricted pick over connA (priority 2). */
async function seedMistralPair() {
  const connB = await seedConnection("mistral", "B-unauth", 1);
  const connA = await seedConnection("mistral", "A-allowed", 2);
  return { connA, connB };
}

async function seedOllamaPair() {
  const connB = await seedConnection("ollama-local", "ollama-B-unauth", 1, {
    providerSpecificData: { baseUrl: "http://127.0.0.1:11435" },
  });
  const connA = await seedConnection("ollama-local", "ollama-A-allowed", 2, {
    providerSpecificData: { baseUrl: "http://127.0.0.1:11434" },
  });
  return { connA, connB };
}

/** A private-LAN keyless provider node with connB (priority 1) and connA (priority 2). */
async function seedLanNodePair(prefix: string) {
  const node = (await createProviderNode({
    type: "openai-compatible-embeddings",
    name: `LAN ${prefix}`,
    prefix,
    apiType: "embeddings",
    baseUrl: "http://10.20.0.5:11434/v1",
  })) as Record<string, unknown>;
  const nodeId = node.id as string;
  const connB = await seedConnection(nodeId, `${prefix}-B-unauth`, 1);
  const connA = await seedConnection(nodeId, `${prefix}-A-allowed`, 2);
  return { connA, connB };
}

/** Self-hosted provider where only connB advertises the embeddings endpoint for SYNCED_MODEL. */
async function seedSyncedRoute() {
  const { connA, connB } = await seedOllamaPair();
  await replaceSyncedAvailableModelsForConnection("ollama-local", connB, [
    { id: "custom-embed-v1", name: "Custom Embed", supportedEndpoints: ["embeddings"] },
  ]);
  return { connA, connB };
}

function apiKeyFor(allowedConnections: string[]) {
  return apiKeysDb.createApiKey("embed-scope-key", "machine-embed-scope", [], {
    allowedConnections,
  });
}

function mockUpstream() {
  const calls: UpstreamCall[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    const auth = new Headers(init?.headers).get("authorization") || "";
    calls.push({ url, key: auth.replace(/^Bearer\s+/i, "") });
    return new Response(
      JSON.stringify({
        data: [{ object: "embedding", embedding: [0.1, 0.2, 0.3], index: 0 }],
        usage: { prompt_tokens: 3, total_tokens: 3 },
      }),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  }) as typeof fetch;
  return {
    calls,
    restore: () => {
      globalThis.fetch = originalFetch;
    },
  };
}

type Upstream = ReturnType<typeof mockUpstream>;

async function withUpstream(run: (upstream: Upstream) => Promise<void>): Promise<void> {
  const upstream = mockUpstream();
  try {
    await run(upstream);
  } finally {
    upstream.restore();
  }
}

function postEmbeddings(body: Record<string, unknown>, apiKey?: string): Promise<Response> {
  return embeddingsRoute.POST(
    new Request("http://localhost/v1/embeddings", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
      },
      body: JSON.stringify(body),
    }),
    {}
  );
}

async function comboOf(name: string, steps: Array<Record<string, unknown>>) {
  await createCombo({ name, strategy: "priority", models: steps });
}

async function rowsSince(
  since: string,
  predicate: (row: CallLogRow) => boolean,
  label: string
): Promise<CallLogRow[]> {
  const deadline = Date.now() + 4000;
  for (;;) {
    const rows = (await callLogs.getCallLogs({ limit: 500 })).filter(
      (row: CallLogRow) => row.timestamp >= since && predicate(row)
    );
    if (rows.length > 0) return rows;
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function assertFailClosed(res: Response, upstream: Upstream, label: string) {
  assert.equal(
    res.status,
    400,
    `${label}: expected fail-closed 400, got ${res.status} via ${JSON.stringify(upstream.calls)}`
  );
  assert.deepEqual(upstream.calls, [], `${label}: no upstream call may be made`);
  const body = (await res.json()) as { error?: { message?: string } };
  assert.ok(body.error?.message, `${label}: the error body must stay readable`);
}

// ─── 1. Disjoint API-key allowlist × combo step allowlist ───────────────────────

test("disjoint api-key × step allowlists fail closed and record a combo rejection", async () => {
  const { connA, connB } = await seedMistralPair();
  const apiKey = await apiKeyFor([connA]);
  await comboOf("scope-disjoint", [{ kind: "model", model: MODEL, allowedConnectionIds: [connB] }]);
  const since = new Date().toISOString();
  await withUpstream(async (upstream) => {
    const res = await postEmbeddings({ model: "scope-disjoint", input: "hi" }, apiKey.key);
    const correlationId = res.headers.get("X-Correlation-Id");
    const selected = res.headers.get("X-OmniRoute-Selected-Connection-Id");
    await assertFailClosed(res, upstream, "disjoint step");
    assert.notEqual(selected, connB);
    assert.match(correlationId || "", UUID_RE);

    const [row] = await rowsSince(
      since,
      (r) => r.comboName === "scope-disjoint",
      "rejected combo row"
    );
    assert.equal(row.status, 400);
    assert.equal(row.requestedModel, "scope-disjoint");
    assert.equal(row.correlationId, correlationId);
    assert.notEqual(row.connectionId, connB);
  });
});

// ─── 2. Disjoint step 1 + authorized step 2 ─────────────────────────────────────

test("a disjoint step 1 fails closed without dispatch and the combo fails over to step 2", async () => {
  const { connA, connB } = await seedMistralPair();
  const apiKey = await apiKeyFor([connA]);
  await comboOf("scope-failover", [
    { kind: "model", model: MODEL, allowedConnectionIds: [connB] },
    { kind: "model", model: MODEL, allowedConnectionIds: [connA] },
  ]);
  const since = new Date().toISOString();
  await withUpstream(async (upstream) => {
    const res = await postEmbeddings({ model: "scope-failover", input: "hi" }, apiKey.key);
    assert.equal(res.status, 200);
    assert.deepEqual(
      upstream.calls.map((c) => c.key),
      ["key-A-allowed"],
      "step 1 must never reach connB"
    );
    assert.equal(res.headers.get("X-OmniRoute-Selected-Connection-Id"), connA);
    const correlationId = res.headers.get("X-Correlation-Id");
    assert.match(correlationId || "", UUID_RE);

    const rows = await rowsSince(since, (r) => r.comboName === "scope-failover", "winner row");
    assert.ok(
      rows.every((r) => r.connectionId !== connB),
      "no attempt may be logged on connB"
    );
    const winner = rows.find((r) => r.status === 200);
    assert.ok(winner, "the step 2 success must be logged");
    assert.equal(winner.connectionId, connA);
    assert.equal(winner.requestedModel, "scope-failover");
    assert.ok(winner.comboStepId && winner.comboExecutionKey);
    assert.equal(winner.correlationId, correlationId);
  });
});

// ─── 3. Pinned connection outside the allowlist / conflicting pins ──────────────

test("a step pinned to a connection outside the api-key allowlist fails closed", async () => {
  const { connA, connB } = await seedMistralPair();
  const apiKey = await apiKeyFor([connA]);
  await comboOf("scope-pinned", [{ kind: "model", model: MODEL, connectionId: connB }]);
  await withUpstream(async (upstream) => {
    const res = await postEmbeddings({ model: "scope-pinned", input: "hi" }, apiKey.key);
    await assertFailClosed(res, upstream, "pinned step outside allowlist");
  });
});

test("direct calls with a pin outside the allowlist or conflicting pins fail closed", async () => {
  const { connA, connB } = await seedMistralPair();
  await comboOf("scope-pin-conflict", [{ kind: "model", model: MODEL, connectionId: connB }]);
  await withUpstream(async (upstream) => {
    const outside = await createEmbeddingResponse(
      { model: MODEL, input: "hi" },
      { allowedConnections: [connA], connectionId: connB }
    );
    await assertFailClosed(outside, upstream, "direct pin outside allowlist");

    const conflict = await createEmbeddingResponse(
      { model: "scope-pin-conflict", input: "hi" },
      { connectionId: connA }
    );
    await assertFailClosed(conflict, upstream, "options pin connA vs step pin connB");
  });
});

// ─── 4. Keyless local / LAN providers ───────────────────────────────────────────

test("ollama-local fails closed on disjoint allowlists and out-of-allowlist pins", async () => {
  const { connA, connB } = await seedOllamaPair();
  const apiKey = await apiKeyFor([connA]);
  await comboOf("scope-ollama-disjoint", [
    { kind: "model", model: "ollama-local/nomic-embed-text", allowedConnectionIds: [connB] },
  ]);
  await comboOf("scope-ollama-pinned", [
    { kind: "model", model: "ollama-local/nomic-embed-text", connectionId: connB },
  ]);
  await withUpstream(async (upstream) => {
    const disjoint = await postEmbeddings(
      { model: "scope-ollama-disjoint", input: "hi" },
      apiKey.key
    );
    await assertFailClosed(disjoint, upstream, "ollama disjoint step");

    const pinned = await postEmbeddings({ model: "scope-ollama-pinned", input: "hi" }, apiKey.key);
    await assertFailClosed(pinned, upstream, "ollama pinned step outside allowlist");
  });
});

test("a private LAN provider node fails closed on disjoint allowlists and outside pins", async () => {
  const { connA, connB } = await seedLanNodePair("lanscope1");
  const apiKey = await apiKeyFor([connA]);
  await comboOf("scope-lan-disjoint", [
    { kind: "model", model: "lanscope1/nomic-embed-text", allowedConnectionIds: [connB] },
  ]);
  await comboOf("scope-lan-pinned", [
    { kind: "model", model: "lanscope1/nomic-embed-text", connectionId: connB },
  ]);
  await withUpstream(async (upstream) => {
    const disjoint = await postEmbeddings({ model: "scope-lan-disjoint", input: "hi" }, apiKey.key);
    await assertFailClosed(disjoint, upstream, "LAN disjoint step");

    const pinned = await postEmbeddings({ model: "scope-lan-pinned", input: "hi" }, apiKey.key);
    await assertFailClosed(pinned, upstream, "LAN pinned step outside allowlist");
  });
});

test("a combo-shaped call carrying an explicit empty allowlist never dispatches anonymously", async () => {
  await withUpstream(async (upstream) => {
    const res = await createEmbeddingResponse(
      { model: "ollama-local/nomic-embed-text", input: "hi" },
      { isCombo: true, allowedConnections: [] }
    );
    await assertFailClosed(res, upstream, "combo deny-all on ollama-local");
  });
});

// ─── 5. Allowlists × synced endpoint route connections ──────────────────────────

test("an api-key allowlist disjoint from the synced route fails closed", async () => {
  const { connA } = await seedSyncedRoute();
  const apiKey = await apiKeyFor([connA]);
  await withUpstream(async (upstream) => {
    const res = await postEmbeddings({ model: SYNCED_MODEL, input: "hi" }, apiKey.key);
    await assertFailClosed(res, upstream, "api-key × synced route");
  });
});

test("a combo step allowlist disjoint from the synced route fails closed", async () => {
  const { connA } = await seedSyncedRoute();
  await comboOf("scope-synced-step", [
    { kind: "model", model: SYNCED_MODEL, allowedConnectionIds: [connA] },
  ]);
  await withUpstream(async (upstream) => {
    const res = await postEmbeddings({ model: "scope-synced-step", input: "hi" });
    await assertFailClosed(res, upstream, "step allowlist × synced route");
  });
});

test("a disjoint api-key × step deny-all is not widened by the synced route", async () => {
  const { connA, connB } = await seedSyncedRoute();
  const apiKey = await apiKeyFor([connA]);
  await comboOf("scope-synced-deny", [
    { kind: "model", model: SYNCED_MODEL, allowedConnectionIds: [connB] },
  ]);
  await withUpstream(async (upstream) => {
    const res = await postEmbeddings({ model: "scope-synced-deny", input: "hi" }, apiKey.key);
    await assertFailClosed(res, upstream, "deny-all × synced route");
  });
});

test("a pinned connection outside the synced route connections fails closed", async () => {
  const { connA } = await seedSyncedRoute();
  await withUpstream(async (upstream) => {
    const res = await createEmbeddingResponse(
      { model: SYNCED_MODEL, input: "hi" },
      { connectionId: connA }
    );
    await assertFailClosed(res, upstream, "pin connA × synced [connB]");
  });
});

// ─── Controls ───────────────────────────────────────────────────────────────────

test("control: overlapping api-key × step allowlists select the shared connection", async () => {
  const { connA, connB } = await seedMistralPair();
  const apiKey = await apiKeyFor([connA, connB]);
  await comboOf("scope-overlap", [{ kind: "model", model: MODEL, allowedConnectionIds: [connB] }]);
  await withUpstream(async (upstream) => {
    const res = await postEmbeddings({ model: "scope-overlap", input: "hi" }, apiKey.key);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("X-OmniRoute-Selected-Connection-Id"), connB);
    assert.deepEqual(
      upstream.calls.map((c) => c.key),
      ["key-B-unauth"]
    );
  });
});

test("control: an unrestricted api key (allowedConnections [] in the DB) stays unrestricted", async () => {
  const apiKey = await apiKeysDb.createApiKey("embed-scope-open", "machine-embed-scope");
  const stored = (await apiKeysDb.getApiKeyById(apiKey.id)) as Record<string, unknown> | null;
  assert.deepEqual(stored?.allowedConnections, [], "the DB stores an unrestricted key as []");
  const mistralConn = await seedConnection("mistral", "open-mistral", 1);
  await comboOf("scope-open-local", [{ kind: "model", model: "ollama-local/nomic-embed-text" }]);
  await comboOf("scope-open-remote", [{ kind: "model", model: MODEL }]);
  await withUpstream(async (upstream) => {
    const local = await postEmbeddings({ model: "scope-open-local", input: "hi" }, apiKey.key);
    assert.equal(local.status, 200, "the keyless local step must still dispatch");
    assert.match(upstream.calls[0]?.url || "", /localhost|127\.0\.0\.1/);

    const remote = await postEmbeddings({ model: "scope-open-remote", input: "hi" }, apiKey.key);
    assert.equal(remote.status, 200);
    assert.equal(remote.headers.get("X-OmniRoute-Selected-Connection-Id"), mistralConn);
    assert.equal(upstream.calls.length, 2);
  });
});
