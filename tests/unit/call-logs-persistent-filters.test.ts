import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * /dashboard/logs persistent visibility filters (`hideInternal`, `excludeCategories`).
 *
 * Covers SQL filtering in getCallLogs(), exact SQL ↔ JS parity for the in-memory
 * active/completed rows merged by GET /api/usage/call-logs, the category allowlist,
 * and the anti-spoofing internal request tag (ALS + process-secret loopback token).
 */

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-calllogs-persistent-"));
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.CALL_LOG_RETENTION_DAYS = "3650";

const core = await import("../../src/lib/db/core.ts");
const callLogs = await import("../../src/lib/usage/callLogs.ts");
const usageHistory = await import("../../src/lib/usage/usageHistory.ts");
const completedDetails = await import("../../src/lib/usage/completedRequestDetails.ts");
const route = await import("../../src/app/api/usage/call-logs/route.ts");
const classification = await import("../../src/lib/usage/callLogs/classification.ts");
const categories = await import("../../src/shared/utils/callLogCategories.ts");
const requestTypeContext = await import("../../src/lib/usage/callLogRequestTypeContext.ts");

type SeedRow = {
  id: string;
  path: string | null;
  model?: string;
  request_type?: string | null;
  source_format?: string | null;
};

// Historical + newly tagged internal rows. `request_type IS NULL` rows are the
// pre-existing connection-test / model-sync shapes already in users' databases.
const INTERNAL_ROWS: SeedRow[] = [
  {
    id: "int-connection-test-legacy",
    path: "/api/providers/test",
    model: "connection-test",
    source_format: "test",
  },
  {
    id: "int-connection-test-tagged",
    path: "/api/providers/test",
    model: "connection-test",
    request_type: "connection-test",
    source_format: "test",
  },
  {
    id: "int-model-sync",
    path: "/api/providers/openai/models",
    model: "model-sync",
    request_type: "model-sync",
    source_format: "-",
  },
  { id: "int-sync-models-legacy", path: "/api/providers/conn-1/sync-models", model: "x" },
  { id: "int-model-test-chat", path: "/v1/chat/completions", request_type: "model-test" },
  { id: "int-combo-test-chat", path: "/v1/chat/completions", request_type: "combo-test" },
  { id: "int-model-test-embed", path: "/v1/embeddings", request_type: "model-test" },
  { id: "int-combo-test-embed", path: "/v1/embeddings", request_type: "combo-test" },
  { id: "int-source-test-only", path: "/v1/chat/completions", source_format: "test" },
];

// Legitimate user traffic that hideInternal must NEVER hide — including NULL columns.
const USER_ROWS: SeedRow[] = [
  { id: "user-v1-chat-null", path: "/v1/chat/completions" },
  {
    id: "user-v1-chat-openai",
    path: "/v1/chat/completions",
    request_type: null,
    source_format: "openai",
  },
  { id: "user-v1beta", path: "/v1beta/models/gemini-2.5-flash:generateContent" },
  { id: "user-api-v1beta", path: "/api/v1beta/models/gemini-2.5-pro:streamGenerateContent" },
  { id: "user-responses", path: "/responses", source_format: "openai-responses" },
  { id: "user-chat-root", path: "/chat/completions" },
  { id: "user-codex", path: "/codex/responses" },
  { id: "user-cursor-cli", path: "/api/cursor-cli/test" },
  { id: "user-messages", path: "/v1/messages", source_format: "claude" },
  { id: "user-embeddings-legacy", path: "/v1/embeddings" },
  { id: "user-embeddings-tagged", path: "/v1/embeddings", request_type: "embeddings" },
  { id: "user-embeddings-upper", path: "/API/V1/EMBEDDINGS" },
  { id: "user-rerank-legacy", path: "/v1/rerank" },
  { id: "user-rerank-tagged", path: "/v1/rerank", request_type: "rerank" },
  { id: "user-search", path: "/v1/search", request_type: "search" },
  { id: "user-images", path: "/v1/images/generations" },
  { id: "user-videos", path: "/v1/videos/generations" },
  { id: "user-music", path: "/v1/music/generations" },
  { id: "user-completions", path: "/v1/completions" },
  { id: "user-classify", path: "/v1/classify" },
  { id: "user-segment", path: "/v1/segment" },
  { id: "user-ws-responses", path: "/v1/responses", request_type: "responses_websocket" },
  { id: "user-antigravity", path: "/v1/chat/completions", source_format: "antigravity" },
  { id: "user-null-path", path: null },
];

const ALL_ROWS = [...INTERNAL_ROWS, ...USER_ROWS];
const ALL_IDS = ALL_ROWS.map((row) => row.id).sort();
const INTERNAL_IDS = new Set(INTERNAL_ROWS.map((row) => row.id));

function seedRows(rows: SeedRow[] = ALL_ROWS) {
  const db = core.getDbInstance();
  const insert = db.prepare(`
    INSERT INTO call_logs (
      id, timestamp, method, path, status, model, provider, source_format, request_type, detail_state
    ) VALUES (
      @id, @timestamp, 'POST', @path, 200, @model, 'openai', @source_format, @request_type, 'none'
    )
  `);
  const base = Date.parse("2026-11-01T00:00:00.000Z");
  rows.forEach((row, index) => {
    insert.run({
      id: row.id,
      timestamp: new Date(base + index * 1000).toISOString(),
      path: row.path,
      model: row.model ?? "openai/gpt-4.1",
      source_format: row.source_format ?? null,
      request_type: row.request_type ?? null,
    });
  });
}

async function sqlIds(filter: Record<string, unknown>): Promise<string[]> {
  const rows = await callLogs.getCallLogs({ ...filter, limit: 500 });
  return rows.map((row) => row.id).sort();
}

async function jsIds(filter: Record<string, unknown>): Promise<string[]> {
  const rows = await callLogs.getCallLogs({ limit: 500 });
  return rows
    .filter((row) => route.rowMatchesFilter(row, filter))
    .map((row) => row.id)
    .sort();
}

function resetState() {
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  fs.mkdirSync(TEST_DATA_DIR, { recursive: true });
  usageHistory.clearPendingRequests();
  completedDetails.clearCompletedDetails();
}

test.beforeEach(resetState);

test.after(async () => {
  await callLogs.closeCallLogSaves(500);
  usageHistory.clearPendingRequests();
  completedDetails.clearCompletedDetails();
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

// ── SQL: hideInternal ──────────────────────────────────────────────────────

test("hideInternal drops historical + tagged internal rows and keeps every user row", async () => {
  seedRows();
  const ids = await sqlIds({ hideInternal: true });
  const expected = USER_ROWS.map((row) => row.id).sort();
  assert.deepEqual(ids, expected);
  for (const id of INTERNAL_IDS) assert.ok(!ids.includes(id), `${id} must be hidden`);
});

test("hideInternal keeps user rows whose request_type and source_format are NULL", async () => {
  seedRows(USER_ROWS.filter((row) => !row.request_type && !row.source_format));
  const all = await sqlIds({});
  assert.ok(all.length >= 10, "seeded NULL-column user rows");
  assert.deepEqual(await sqlIds({ hideInternal: true }), all);
});

test("hideInternal is opt-in and excludeTests keeps its allowlist semantics", async () => {
  seedRows();
  assert.deepEqual(await sqlIds({}), ALL_IDS);
  assert.deepEqual(await sqlIds({ hideInternal: false }), ALL_IDS);
  const excludeTests = await sqlIds({ excludeTests: true });
  assert.ok(excludeTests.includes("int-model-test-chat"), "excludeTests is a path allowlist only");
  assert.ok(!excludeTests.includes("user-v1beta"), "excludeTests still drops non-/v1 paths");
});

// ── SQL: excludeCategories ─────────────────────────────────────────────────

test("excludeCategories=embeddings drops legacy, tagged and internal embedding rows only", async () => {
  seedRows();
  const ids = await sqlIds({ excludeCategories: ["embeddings"] });
  const embeddingIds = [
    "int-combo-test-embed",
    "int-model-test-embed",
    "user-embeddings-legacy",
    "user-embeddings-tagged",
    "user-embeddings-upper",
  ];
  assert.deepEqual(
    ids,
    ALL_IDS.filter((id) => !embeddingIds.includes(id))
  );
});

test("multi-category exclusion drops embeddings, rerank and images without collateral", async () => {
  seedRows();
  const ids = await sqlIds({ excludeCategories: ["embeddings", "rerank", "images"] });
  const dropped = new Set([
    "int-combo-test-embed",
    "int-model-test-embed",
    "user-embeddings-legacy",
    "user-embeddings-tagged",
    "user-embeddings-upper",
    "user-rerank-legacy",
    "user-rerank-tagged",
    "user-images",
  ]);
  assert.deepEqual(
    ids,
    ALL_IDS.filter((id) => !dropped.has(id))
  );
});

test("each category matches its expected rows in SQL", async () => {
  seedRows();
  const expectations: Record<string, string[]> = {
    search: ["user-search"],
    videos: ["user-videos"],
    music: ["user-music"],
    completions: ["user-completions"],
    classify: ["user-classify", "user-segment"],
    messages: ["user-messages"],
  };
  for (const [category, hidden] of Object.entries(expectations)) {
    const ids = await sqlIds({ excludeCategories: [category] });
    assert.deepEqual(
      ALL_IDS.filter((id) => !ids.includes(id)),
      [...hidden].sort(),
      `category ${category}`
    );
  }
});

test("chat and responses categories cover gateway and native client paths", async () => {
  seedRows();
  const chatKept = await sqlIds({ excludeCategories: ["chat"] });
  for (const id of [
    "user-v1-chat-null",
    "user-v1beta",
    "user-api-v1beta",
    "user-chat-root",
    "user-antigravity",
  ]) {
    assert.ok(!chatKept.includes(id), `chat hides ${id}`);
  }
  assert.ok(chatKept.includes("user-responses"));
  const responsesKept = await sqlIds({ excludeCategories: ["responses"] });
  for (const id of ["user-responses", "user-codex", "user-ws-responses"]) {
    assert.ok(!responsesKept.includes(id), `responses hides ${id}`);
  }
  assert.ok(responsesKept.includes("user-v1-chat-null"));
});

test("hideInternal and excludeCategories independently catch internal embedding tests", async () => {
  seedRows();
  const both = await sqlIds({ hideInternal: true, excludeCategories: ["embeddings"] });
  const onlyCategory = await sqlIds({ hideInternal: false, excludeCategories: ["embeddings"] });
  const onlyInternal = await sqlIds({ hideInternal: true });
  for (const id of ["int-model-test-embed", "int-combo-test-embed"]) {
    assert.ok(!both.includes(id));
    assert.ok(!onlyCategory.includes(id), `${id} hidden by embeddings category alone`);
    assert.ok(!onlyInternal.includes(id), `${id} hidden by hideInternal alone`);
  }
  assert.ok(onlyCategory.includes("int-model-test-chat"), "category filter keeps chat tests");
  assert.ok(!both.includes("user-embeddings-legacy"));
  assert.ok(both.includes("user-v1beta"));
});

// ── Allowlist enforcement ──────────────────────────────────────────────────

test("unknown or malicious categories are ignored by the parser and SQL builder", async () => {
  assert.deepEqual(
    categories.parseExcludedCategoriesParam(
      " Embeddings ,rerank,'; DROP TABLE call_logs;--,__proto__,constructor,embeddings,,"
    ),
    ["embeddings", "rerank"]
  );
  assert.deepEqual(categories.parseExcludedCategoriesParam(null), []);
  assert.deepEqual(categories.parseExcludedCategoriesParam(""), []);
  assert.deepEqual(categories.normalizeExcludedCategories("embeddings"), []);
  // Canonical CALL_LOG_HIDEABLE_CATEGORIES order, regardless of input order.
  assert.deepEqual(categories.normalizeExcludedCategories(["chat", 7, null, "images"]), [
    "images",
    "chat",
  ]);
  assert.equal(categories.isCallLogCategory("rerank"), true);
  assert.equal(categories.isCallLogCategory("toString"), false);
  assert.equal(classification.buildExcludeCategoriesSqlCondition(["bogus", "1=1"]), null);
  assert.equal(classification.buildExcludeCategoriesSqlCondition(undefined), null);

  const sql = classification.buildExcludeCategoriesSqlCondition([
    "embeddings",
    "'; DROP TABLE call_logs;--",
  ]);
  assert.ok(sql && !sql.includes("DROP"), "user strings never reach SQL");

  seedRows();
  assert.deepEqual(await sqlIds({ excludeCategories: ["'; DROP TABLE call_logs;--"] }), ALL_IDS);
  assert.deepEqual(await sqlIds({ excludeCategories: "embeddings" }), ALL_IDS);
  assert.equal(
    classification.matchesAnyCallLogCategory({ path: "/v1/embeddings" }, ["constructor"]),
    false
  );
  assert.equal(
    classification.matchesCallLogCategory({ path: "/v1/embeddings" }, "__proto__" as never),
    false
  );
});

test("SQL predicates are NULL-safe and wrap every nullable column in COALESCE", () => {
  const hideSql = classification.buildHideInternalSqlCondition();
  assert.match(hideSql, /^NOT \(/);
  assert.doesNotMatch(hideSql, /[^(]cl\.(request_type|path|model|source_format) /);
  assert.match(hideSql, /COALESCE\(cl\.request_type, ''\) = 'model-test'/);
  const catSql = classification.buildExcludeCategoriesSqlCondition(
    categories.CALL_LOG_HIDEABLE_CATEGORIES
  );
  assert.ok(catSql);
  assert.doesNotMatch(catSql, /[^(]cl\.(request_type|path|model|source_format) /);
  assert.equal(categories.CALL_LOG_HIDEABLE_CATEGORIES.length, 11);
});

// ── SQL ↔ JS parity ────────────────────────────────────────────────────────

test("rowMatchesFilter mirrors SQL exactly for hideInternal and every category", async () => {
  seedRows();
  const filters: Record<string, unknown>[] = [
    { hideInternal: true },
    { excludeCategories: [...categories.CALL_LOG_HIDEABLE_CATEGORIES] },
    { hideInternal: true, excludeCategories: ["embeddings", "rerank", "images"] },
    ...categories.CALL_LOG_HIDEABLE_CATEGORIES.map((category) => ({
      excludeCategories: [category],
    })),
  ];
  for (const filter of filters) {
    assert.deepEqual(await jsIds(filter), await sqlIds(filter), JSON.stringify(filter));
  }
  const all = await callLogs.getCallLogs({ limit: 500 });
  for (const row of all) {
    assert.equal(
      classification.isInternalCallLogRow(row),
      INTERNAL_IDS.has(row.id),
      `isInternalCallLogRow(${row.id})`
    );
  }
});

test("JS mirror follows SQLite LIKE (ASCII case-insensitive) and = (case-sensitive)", () => {
  assert.equal(classification.isInternalCallLogRow({ path: "/API/Providers/x/MODELS" }), true);
  assert.equal(classification.isInternalCallLogRow({ path: "/api/providers/models" }), false);
  assert.equal(classification.isInternalCallLogRow({ requestType: "MODEL-TEST" }), false);
  assert.equal(classification.isInternalCallLogRow({ model: "connection-test" }), true);
  assert.equal(classification.isInternalCallLogRow({}), false);
  assert.equal(
    classification.matchesCallLogCategory({ path: "/V1/EMBEDDINGS" }, "embeddings"),
    true
  );
  assert.equal(
    classification.matchesCallLogCategory({ path: "/v1/chat/completions" }, "completions"),
    false
  );
  assert.equal(classification.matchesCallLogCategory({ path: null }, "images"), false);
});

// ── In-memory active / completed rows ──────────────────────────────────────

function trackTaggedPending(requestType: string | null, model: string, endpoint: string) {
  const run = () =>
    usageHistory.trackPendingRequest(model, "openai", "conn-1", true, {
      clientEndpoint: endpoint,
    }) as string;
  return requestType ? requestTypeContext.runWithCallLogRequestType(requestType, run) : run();
}

test("active and completed model-test / combo-test rows carry requestType and are filtered", async () => {
  seedRows();
  const activeModelTest = trackTaggedPending("model-test", "gpt-a", "/v1/chat/completions");
  const activeUser = trackTaggedPending(null, "gpt-b", "/v1/chat/completions");
  const activeEmbed = trackTaggedPending(null, "embed-c", "/v1/embeddings");
  const completedComboTest = trackTaggedPending("combo-test", "gpt-d", "/v1/chat/completions");
  const completedUser = trackTaggedPending(null, "gpt-e", "/v1/chat/completions");
  usageHistory.finalizePendingRequestById(completedComboTest, { status: 200 });
  usageHistory.finalizePendingRequestById(completedUser, { status: 200 });

  assert.equal(usageHistory.getPendingById().get(activeModelTest)?.requestType, "model-test");
  assert.equal(usageHistory.getPendingById().get(activeUser)?.requestType, null);
  assert.equal(
    completedDetails.getCompletedDetails().get(completedComboTest)?.requestType,
    "combo-test"
  );

  const build = async (filter: Record<string, unknown>) => {
    const rows = route.buildCallLogListRows({
      logs: await callLogs.getCallLogs({ ...filter, limit: 500 }),
      connections: [],
      pendingDetails: usageHistory.getPendingById().values(),
      completedDetails: completedDetails.getCompletedDetails().values(),
    });
    return rows.filter((row) => route.rowMatchesFilter(row, filter));
  };

  const unfiltered = await build({});
  const byId = new Map(unfiltered.map((row) => [row.id, row]));
  assert.equal(byId.get(activeModelTest)?.requestType, "model-test");
  assert.equal(byId.get(completedComboTest)?.requestType, "combo-test");
  assert.equal(byId.get(activeUser)?.requestType, null);

  const hidden = (await build({ hideInternal: true })).map((row) => row.id);
  assert.ok(!hidden.includes(activeModelTest), "active model-test hidden");
  assert.ok(!hidden.includes(completedComboTest), "completed combo-test hidden");
  assert.ok(hidden.includes(activeUser) && hidden.includes(completedUser));
  assert.ok(hidden.includes(activeEmbed));
  assert.ok(!hidden.includes("int-model-sync") && hidden.includes("user-v1beta"));

  const noEmbeddings = (await build({ excludeCategories: ["embeddings"] })).map((row) => row.id);
  assert.ok(!noEmbeddings.includes(activeEmbed), "active embedding row hidden");
  assert.ok(noEmbeddings.includes(activeModelTest));
  assert.ok(!noEmbeddings.includes("user-embeddings-legacy"));
});

// ── Anti-spoofing internal request tag ─────────────────────────────────────

test("resolveVerifiedInternalRequestType rejects spoofed headers and wrong tokens", () => {
  const ctx = requestTypeContext;
  const tokenHeader = ctx.INTERNAL_REQUEST_TAG_TOKEN_HEADER;
  const typeHeader = ctx.INTERNAL_REQUEST_TAG_TYPE_HEADER;
  const valid = ctx.buildInternalRequestTagHeaders("combo-test");
  const validToken = valid[tokenHeader];
  assert.match(validToken, /^[0-9a-f]{64}$/);
  assert.notEqual(validToken, "sk_omniroute");

  const req = (headers: Record<string, string>) =>
    new Request("http://localhost/v1/chat/completions", { method: "POST", headers });

  assert.equal(ctx.resolveVerifiedInternalRequestType(req({})), null);
  assert.equal(
    ctx.resolveVerifiedInternalRequestType(
      req({ "X-Internal-Test": "combo-health-check", "X-Request-Id": "model-test-1" })
    ),
    null
  );
  assert.equal(
    ctx.resolveVerifiedInternalRequestType(req({ "X-OmniRoute-Internal-Tag-Type": "combo-test" })),
    null
  );
  assert.equal(
    ctx.resolveVerifiedInternalRequestType(
      req({ [typeHeader]: "combo-test", [tokenHeader]: "0".repeat(64) })
    ),
    null
  );
  assert.equal(
    ctx.resolveVerifiedInternalRequestType(req({ [typeHeader]: "combo-test", [tokenHeader]: "x" })),
    null
  );
  assert.equal(
    ctx.resolveVerifiedInternalRequestType(
      req({ [typeHeader]: "connection-test", [tokenHeader]: validToken })
    ),
    null,
    "only model-test/combo-test can be asserted over loopback"
  );
  assert.equal(ctx.resolveVerifiedInternalRequestType(req(valid)), "combo-test");
  assert.equal(
    ctx.resolveVerifiedInternalRequestType({
      headers: { ...ctx.buildInternalRequestTagHeaders("model-test") },
    }),
    "model-test"
  );
  assert.equal(ctx.resolveVerifiedInternalRequestType(null), null);
  assert.equal(ctx.resolveVerifiedInternalRequestType({}), null);
});

test("request-type ALS is process-wide and scoped to the wrapped call", async () => {
  const ctx = requestTypeContext;
  assert.equal(ctx.getCallLogRequestTypeContext(), null);
  const seen = await ctx.runWithCallLogRequestType(
    ctx.INTERNAL_REQUEST_TYPE_MODEL_TEST,
    async () => {
      await new Promise((resolve) => setTimeout(resolve, 1));
      return ctx.getCallLogRequestTypeContext();
    }
  );
  assert.equal(seen, "model-test");
  assert.equal(ctx.getCallLogRequestTypeContext(), null);
  assert.equal(ctx.INTERNAL_REQUEST_TYPE_CONNECTION_TEST, "connection-test");
  assert.ok(globalThis.__omnirouteCallLogRequestTypeState, "state pinned on globalThis");
});

test("saveCallLog: ALS internal tag takes precedence over the handler requestType", async () => {
  const entry = (id: string) => ({
    id,
    method: "POST",
    path: "/v1/embeddings",
    status: 200,
    model: "openai/text-embedding-3-small",
    provider: "openai",
    requestType: "embeddings",
  });
  await requestTypeContext.runWithCallLogRequestType("model-test", () =>
    callLogs.saveCallLog(entry("als-model-test"))
  );
  await callLogs.saveCallLog(entry("plain-embeddings"));
  await callLogs.saveCallLog({ ...entry("no-type"), requestType: undefined });

  const db = core.getDbInstance();
  const typeOf = (id: string) =>
    (
      db.prepare("SELECT request_type FROM call_logs WHERE id = ?").get(id) as {
        request_type: string | null;
      }
    )?.request_type;
  assert.equal(typeOf("als-model-test"), "model-test");
  assert.equal(typeOf("plain-embeddings"), "embeddings");
  assert.equal(typeOf("no-type"), null);

  const visible = await sqlIds({ hideInternal: true });
  assert.ok(!visible.includes("als-model-test"));
  assert.ok(visible.includes("plain-embeddings"));
});
