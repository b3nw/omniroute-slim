/**
 * /v1/embeddings combo metadata attribution.
 *
 * A combo embedding request (e.g. Honcho sending `{"model": "gemini-embedding-combo"}`)
 * used to land in `call_logs` with `combo_name`, `requested_model`, `combo_step_id`,
 * `combo_execution_key` and `correlation_id` all NULL, and in `usage_history` without
 * `combo_strategy` — so /dashboard/logs showed only the terminal routed model with no
 * combo badge, no requested → routed comparison and no failover grouping. These tests
 * drive the real route handlers against an isolated SQLite DB with a mocked upstream
 * `fetch` and assert the persisted rows, the artifact summary and the response headers.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-embed-combo-meta-"));
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.DISABLE_SQLITE_AUTO_BACKUP = "true";
process.env.API_KEY_SECRET = process.env.API_KEY_SECRET || "embed-combo-meta-secret";

const core = await import("../../src/lib/db/core.ts");
const providersDb = await import("../../src/lib/db/providers.ts");
const apiKeysDb = await import("../../src/lib/db/apiKeys.ts");
const { createCombo } = await import("../../src/lib/db/combos.ts");
const callLogs = await import("../../src/lib/usage/callLogs.ts");
const { readCallArtifact } = await import("../../src/lib/usage/callLogArtifacts.ts");
const embeddingsRoute = await import("../../src/app/api/v1/embeddings/route.ts");
const providerEmbeddingsRoute =
  await import("../../src/app/api/v1/providers/[provider]/embeddings/route.ts");

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ENDPOINT = "/v1/embeddings";

test.after(() => {
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

type CallLogRow = Awaited<ReturnType<typeof callLogs.getCallLogs>>[number];
type UsageRow = {
  provider: string;
  model: string;
  success: number;
  status: string | null;
  comboStrategy: string | null;
  endpoint: string | null;
  connectionId: string | null;
};
type Outcome = number | "throw";

async function seedConnection(
  provider: string,
  extra: Record<string, unknown> = {}
): Promise<string> {
  const conn = (await providersDb.createProviderConnection({
    provider,
    authType: "apikey",
    name: `${provider}-meta`,
    apiKey: `test-key-${provider}`,
    priority: 1,
    isActive: true,
    testStatus: "active",
    ...extra,
  })) as Record<string, unknown>;
  return conn.id as string;
}

/** Mock upstream fetch; each URL is answered by the first matching plan entry (default 200). */
function mockUpstream(plan: Array<[string, Outcome]> = []) {
  const calls: string[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: unknown) => {
    const url = input instanceof Request ? input.url : String(input);
    calls.push(url);
    const outcome = plan.find(([fragment]) => url.includes(fragment))?.[1] ?? 200;
    if (outcome === "throw") throw new TypeError("fetch failed: connect ECONNREFUSED");
    if (outcome !== 200) {
      return new Response(JSON.stringify({ error: { message: `upstream ${outcome}` } }), {
        status: outcome,
        headers: { "content-type": "application/json" },
      });
    }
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

function jsonRequest(url: string, body: Record<string, unknown>, apiKey?: string): Request {
  return new Request(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
    },
    body: JSON.stringify(body),
  });
}

function postEmbeddings(body: Record<string, unknown>, apiKey?: string): Promise<Response> {
  return embeddingsRoute.POST(jsonRequest(`http://localhost${ENDPOINT}`, body, apiKey), {});
}

async function waitFor<T>(probe: () => Promise<T | null> | T | null, label: string): Promise<T> {
  const deadline = Date.now() + 4000;
  for (;;) {
    const value = await probe();
    if (value) return value;
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/** call_logs rows written at/after `since` that satisfy `predicate`, oldest first. */
async function rowsSince(
  since: string,
  predicate: (row: CallLogRow) => boolean,
  count: number,
  label: string
): Promise<CallLogRow[]> {
  return waitFor(async () => {
    const rows = (await callLogs.getCallLogs({ limit: 500 }))
      .filter((row: CallLogRow) => row.timestamp >= since && predicate(row))
      .sort((a: CallLogRow, b: CallLogRow) => a.timestamp.localeCompare(b.timestamp));
    return rows.length >= count ? rows : null;
  }, label);
}

function usageRows(provider: string): UsageRow[] {
  return core
    .getDbInstance()
    .prepare(
      `SELECT provider, model, success, status, combo_strategy AS comboStrategy, endpoint,
        connection_id AS connectionId
       FROM usage_history WHERE provider = ? ORDER BY id`
    )
    .all(provider) as UsageRow[];
}

function assertCorrelationHeader(res: Response): string {
  const correlationId = res.headers.get("X-Correlation-Id");
  assert.ok(correlationId, "response must carry X-Correlation-Id");
  assert.match(correlationId, UUID_RE);
  return correlationId;
}

const apiKey = await apiKeysDb.createApiKey("embed-meta-key", "machine-embed-meta", []);
const mistralConnId = await seedConnection("mistral");

test("direct single-model embedding persists request identity and single-strategy headers", async () => {
  const since = new Date().toISOString();
  const upstream = mockUpstream();
  try {
    const res = await postEmbeddings(
      { model: "mistral/mistral-embed", input: "hello direct" },
      apiKey.key
    );
    assert.equal(res.status, 200);
    const correlationId = assertCorrelationHeader(res);
    assert.match(res.headers.get("X-OmniRoute-Decision") || "", /strategy=single/);
    assert.equal(res.headers.get("X-OmniRoute-Selected-Connection-Id"), mistralConnId);

    const [row] = await rowsSince(since, (r) => r.model === "mistral/mistral-embed", 1, "direct");
    assert.equal(row.status, 200);
    assert.equal(row.path, ENDPOINT);
    assert.equal(row.requestType, "embeddings");
    assert.equal(row.requestedModel, "mistral/mistral-embed");
    assert.equal(row.comboName, null);
    assert.equal(row.comboStepId, null);
    assert.equal(row.comboExecutionKey, null);
    assert.equal(row.correlationId, correlationId);
    assert.equal(row.connectionId, mistralConnId);
    assert.equal(row.apiKeyId, apiKey.id);
    assert.equal(row.sourceFormat, "openai");
    assert.equal(row.targetFormat, "openai");
  } finally {
    upstream.restore();
  }
});

test("bare model embedding preserves the client's bare string as requestedModel", async () => {
  const since = new Date().toISOString();
  const upstream = mockUpstream();
  try {
    const res = await postEmbeddings({ model: "mistral-embed", input: "hello bare" });
    assert.equal(res.status, 200);
    const correlationId = assertCorrelationHeader(res);

    const [row] = await rowsSince(since, (r) => r.model === "mistral/mistral-embed", 1, "bare");
    assert.equal(row.requestedModel, "mistral-embed");
    assert.equal(row.model, "mistral/mistral-embed");
    assert.equal(row.comboName, null);
    assert.equal(row.correlationId, correlationId);
  } finally {
    upstream.restore();
  }
});

test("combo embedding step-1 success persists combo metadata and the combo strategy", async () => {
  const openaiConnId = await seedConnection("openai");
  await createCombo({
    name: "embed-meta-success",
    strategy: "priority",
    models: ["openai/text-embedding-3-small", "vercel-ai-gateway/text-embedding-3-small"],
  });
  const since = new Date().toISOString();
  const upstream = mockUpstream();
  try {
    const res = await postEmbeddings({ model: "embed-meta-success", input: "hello combo" });
    assert.equal(res.status, 200);
    const correlationId = assertCorrelationHeader(res);
    assert.match(res.headers.get("X-OmniRoute-Decision") || "", /strategy=priority/);
    assert.equal(res.headers.get("X-OmniRoute-Selected-Connection-Id"), openaiConnId);
    assert.equal(upstream.calls.length, 1, "step 1 must win without failover");

    const [row] = await rowsSince(
      since,
      (r) => r.model === "openai/text-embedding-3-small",
      1,
      "combo success row"
    );
    assert.equal(row.status, 200);
    assert.equal(row.requestType, "embeddings");
    assert.equal(row.comboName, "embed-meta-success");
    assert.equal(row.requestedModel, "embed-meta-success", "requestedModel is the combo name");
    assert.ok(row.comboStepId, "comboStepId must be recorded");
    assert.ok(row.comboExecutionKey, "comboExecutionKey must be recorded");
    assert.equal(row.correlationId, correlationId);

    const usage = await waitFor(() => usageRows("openai")[0] ?? null, "openai usage row");
    assert.equal(usage.success, 1);
    assert.equal(usage.comboStrategy, "priority");
    assert.equal(usage.endpoint, ENDPOINT);
  } finally {
    upstream.restore();
  }
});

test("combo embedding failover logs both attempts under one correlation id", async () => {
  await seedConnection("together");
  const localConnId = await seedConnection("ollama-local", {
    providerSpecificData: { baseUrl: "http://127.0.0.1:11434" },
  });
  await createCombo({
    name: "gemini-embedding-combo",
    strategy: "priority",
    models: ["together/togethercomputer/m2-bert-80M-8k-retrieval", "ollama-local/embeddinggemma-2"],
  });
  const since = new Date().toISOString();
  const upstream = mockUpstream([["api.together.xyz", 429]]);
  try {
    const res = await postEmbeddings({
      model: "gemini-embedding-combo",
      input: "hello failover",
      dimensions: 768,
    });
    assert.equal(res.status, 200, "the local step must win after the 429");
    const correlationId = assertCorrelationHeader(res);
    assert.match(res.headers.get("X-OmniRoute-Decision") || "", /strategy=priority/);
    assert.equal(res.headers.get("X-OmniRoute-Selected-Connection-Id"), localConnId);

    const rows = await rowsSince(
      since,
      (r) => r.provider === "together" || r.provider === "ollama-local",
      2,
      "failover rows"
    );
    const failed = rows.find((r) => r.provider === "together");
    const winner = rows.find((r) => r.provider === "ollama-local");
    assert.ok(failed && winner, "both attempts must be logged");
    assert.equal(failed.status, 429);
    assert.equal(winner.status, 200);
    assert.equal(failed.model, "together/togethercomputer/m2-bert-80M-8k-retrieval");
    assert.equal(winner.model, "ollama-local/embeddinggemma-2");
    for (const row of [failed, winner]) {
      assert.equal(row.comboName, "gemini-embedding-combo");
      assert.equal(row.requestedModel, "gemini-embedding-combo");
      assert.equal(row.requestType, "embeddings");
      assert.equal(row.correlationId, correlationId, "attempts share the correlation id");
      assert.ok(row.comboStepId && row.comboExecutionKey);
    }
    assert.notEqual(failed.comboStepId, winner.comboStepId);
    assert.notEqual(failed.comboExecutionKey, winner.comboExecutionKey);

    const detail = await callLogs.getCallLogById(winner.id);
    assert.equal(detail?.comboName, "gemini-embedding-combo");
    assert.equal(detail?.requestedModel, "gemini-embedding-combo");
    assert.equal(detail?.correlationId, correlationId);
    const artifact = readCallArtifact(detail?.artifactRelPath ?? null).artifact;
    assert.ok(artifact, "winning attempt must have a readable artifact");
    const summary = artifact.summary as Record<string, unknown>;
    assert.equal(summary.comboName, "gemini-embedding-combo");
    assert.equal(summary.requestedModel, "gemini-embedding-combo");
    assert.equal(summary.comboStepId, winner.comboStepId);
    assert.equal(summary.comboExecutionKey, winner.comboExecutionKey);
    assert.equal(summary.correlationId, correlationId);
    assert.equal(summary.requestType, "embeddings");

    const [failedUsage] = usageRows("together");
    assert.ok(failedUsage, "failed attempt must be recorded in usage_history");
    assert.equal(failedUsage.success, 0);
    assert.equal(failedUsage.status, "429");
    assert.equal(failedUsage.comboStrategy, "priority");
    assert.equal(failedUsage.endpoint, ENDPOINT);
    const winUsage = await waitFor(() => usageRows("ollama-local")[0] ?? null, "local usage");
    assert.equal(winUsage.success, 1);
    assert.equal(winUsage.comboStrategy, "priority");
    assert.equal(winUsage.endpoint, ENDPOINT);
  } finally {
    upstream.restore();
  }
});

test("combo embedding upstream fetch exception keeps combo metadata on the 502 row", async () => {
  await seedConnection("nebius");
  await createCombo({
    name: "embed-meta-throw",
    strategy: "priority",
    models: ["nebius/Qwen/Qwen3-Embedding-8B"],
  });
  const since = new Date().toISOString();
  const upstream = mockUpstream([["nebius.com", "throw"]]);
  try {
    const res = await postEmbeddings({ model: "embed-meta-throw", input: "hello throw" });
    assert.ok(res.status >= 400);
    const correlationId = assertCorrelationHeader(res);

    const [row] = await rowsSince(since, (r) => r.provider === "nebius", 1, "exception row");
    assert.equal(row.status, 502);
    assert.equal(row.comboName, "embed-meta-throw");
    assert.equal(row.requestedModel, "embed-meta-throw");
    assert.ok(row.comboStepId && row.comboExecutionKey);
    assert.equal(row.correlationId, correlationId);
    assert.equal(row.requestType, "embeddings");
  } finally {
    upstream.restore();
  }
});

test("combo embedding with every target exhausted records one terminal rejected row", async () => {
  await createCombo({
    name: "embed-meta-exhausted",
    strategy: "priority",
    models: ["upstage/embedding-query"],
  });
  const since = new Date().toISOString();
  const upstream = mockUpstream();
  try {
    const res = await postEmbeddings({ model: "embed-meta-exhausted", input: "hello none" });
    assert.ok(res.status >= 400);
    assert.equal(upstream.calls.length, 0, "no credentials, so nothing is dispatched");
    const correlationId = assertCorrelationHeader(res);
    const body = (await res.json()) as { error?: { message?: string } };
    assert.ok(body.error?.message, "the error body must stay readable");

    const [row] = await rowsSince(
      since,
      (r) => r.provider === "embed-meta-exhausted",
      1,
      "terminal rejected row"
    );
    assert.equal(row.status, res.status);
    assert.equal(row.comboName, "embed-meta-exhausted");
    assert.equal(row.requestedModel, "embed-meta-exhausted");
    assert.equal(row.requestType, "embeddings");
    assert.equal(row.path, ENDPOINT);
    assert.equal(row.correlationId, correlationId);

    const [usage] = usageRows("embed-meta-exhausted");
    assert.ok(usage, "terminal failure must reach usage_history");
    assert.equal(usage.success, 0);
    assert.equal(usage.comboStrategy, "priority");
    assert.equal(usage.endpoint, ENDPOINT);
  } finally {
    upstream.restore();
  }
});

test("combo dimension conflict rejection returns 400 with correlation id and combo metadata", async () => {
  await createCombo({
    name: "embed-meta-dimconflict",
    strategy: "priority",
    models: ["mistral/mistral-embed", "openai/text-embedding-3-small"],
  });
  const since = new Date().toISOString();
  const upstream = mockUpstream();
  try {
    const res = await postEmbeddings({ model: "embed-meta-dimconflict", input: "hello dims" });
    assert.equal(res.status, 400);
    assert.equal(upstream.calls.length, 0);
    const correlationId = assertCorrelationHeader(res);
    const body = (await res.json()) as { error?: { message?: string } };
    assert.match(body.error?.message || "", /incompatible vector dimensions/);

    const [row] = await rowsSince(
      since,
      (r) => r.comboName === "embed-meta-dimconflict" || r.provider === "embed-meta-dimconflict",
      1,
      "dimension conflict row"
    );
    assert.equal(row.status, 400);
    assert.equal(row.comboName, "embed-meta-dimconflict");
    assert.equal(row.requestedModel, "embed-meta-dimconflict");
    assert.equal(row.requestType, "embeddings");
    assert.equal(row.correlationId, correlationId);
  } finally {
    upstream.restore();
  }
});

test("POST /v1/providers/[provider]/embeddings keeps the bare requestedModel and api key", async () => {
  const since = new Date().toISOString();
  const upstream = mockUpstream();
  try {
    const req = jsonRequest(
      "http://localhost/v1/providers/mistral/embeddings",
      { model: "mistral-embed", input: "hello provider route" },
      apiKey.key
    );
    const res = await providerEmbeddingsRoute.POST(req, {
      params: Promise.resolve({ provider: "mistral" }),
    });
    assert.equal(res.status, 200);

    const [row] = await rowsSince(
      since,
      (r) => r.model === "mistral/mistral-embed",
      1,
      "provider route row"
    );
    assert.equal(row.requestedModel, "mistral-embed");
    assert.equal(row.apiKeyId, apiKey.id);
    assert.equal(row.apiKeyName, "embed-meta-key");
    assert.match(row.correlationId || "", UUID_RE);
    assert.equal(row.requestType, "embeddings");
    assert.equal(row.comboName, null);
  } finally {
    upstream.restore();
  }
});
