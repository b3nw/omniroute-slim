import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-calllogs-row-filter-"));
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.DISABLE_SQLITE_AUTO_BACKUP = "true";

const core = await import("../../src/lib/db/core.ts");
const callLogs = await import("../../src/lib/usage/callLogs.ts");
const { rowMatchesFilter } = await import("../../src/app/api/usage/call-logs/route.ts");

test.after(() => {
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test.describe("call-logs rowMatchesFilter unit tests", () => {
  const baseRow = {
    id: "log-1",
    status: 200,
    model: "openai/gpt-4o",
    provider: "openai",
    providerDisplay: "OpenAI Main",
    account: "Work Account",
    apiKeyName: "DevKey",
    comboName: "SmartRouter",
    correlationId: "corr-12345",
    path: "/v1/chat/completions",
    error: null,
  };

  test("status filter matches ok, error, and explicit status codes", () => {
    assert.equal(rowMatchesFilter(baseRow, { status: "ok" }), true);
    assert.equal(rowMatchesFilter(baseRow, { status: "error" }), false);
    assert.equal(rowMatchesFilter(baseRow, { status: 200 }), true);
    assert.equal(rowMatchesFilter(baseRow, { status: 500 }), false);

    const errorRow = { ...baseRow, status: 500, error: "Internal Error" };
    assert.equal(rowMatchesFilter(errorRow, { status: "ok" }), false);
    assert.equal(rowMatchesFilter(errorRow, { status: "error" }), true);
  });

  test("provider filter matches provider name and excludes mismatched in-memory rows", () => {
    assert.equal(rowMatchesFilter(baseRow, { provider: "openai" }), true);
    assert.equal(rowMatchesFilter(baseRow, { provider: "anthropic" }), false);
  });

  test("model filter matches model name and excludes mismatched in-memory rows", () => {
    assert.equal(rowMatchesFilter(baseRow, { model: "gpt-4o" }), true);
    assert.equal(rowMatchesFilter(baseRow, { model: "claude-3-5-sonnet" }), false);
  });

  test("search query matches across haystack fields", () => {
    assert.equal(rowMatchesFilter(baseRow, { search: "SmartRouter" }), true);
    assert.equal(rowMatchesFilter(baseRow, { search: "DevKey" }), true);
    assert.equal(rowMatchesFilter(baseRow, { search: "corr-12345" }), true);
    assert.equal(rowMatchesFilter(baseRow, { search: "non-existent" }), false);
  });

  test("negative search queries filter out matching rows", () => {
    assert.equal(rowMatchesFilter(baseRow, { search: "-gpt-4o" }), false);
    assert.equal(rowMatchesFilter(baseRow, { search: "-openai" }), false);
    assert.equal(rowMatchesFilter(baseRow, { search: "-SmartRouter" }), false);

    // Non-matching negative tokens should return true
    assert.equal(rowMatchesFilter(baseRow, { search: "-claude" }), true);
    assert.equal(rowMatchesFilter(baseRow, { search: "-anthropic" }), true);
  });

  test("combined positive and negative search queries", () => {
    // positive match + non-matching negative
    assert.equal(rowMatchesFilter(baseRow, { search: "openai -claude" }), true);

    // positive match + matching negative
    assert.equal(rowMatchesFilter(baseRow, { search: "openai -gpt-4o" }), false);
  });

  test("standalone dash edge cases", () => {
    // Exclude dash-containing fields for this test
    const dashlessRow = { ...baseRow, correlationId: "corr12345" };
    // Single dash shouldn't count as negative token, just positive search for "-"
    assert.equal(rowMatchesFilter({ ...dashlessRow, model: "a-b" }, { search: "-" }), true);
    assert.equal(rowMatchesFilter({ ...dashlessRow, model: "ab" }, { search: "-" }), false);

    // Dash prefixing something else
    assert.equal(rowMatchesFilter({ ...dashlessRow, model: "a-b" }, { search: "a-b" }), true);
    assert.equal(rowMatchesFilter({ ...dashlessRow, model: "a-b" }, { search: "-a-b" }), false);
  });
});

test.describe("call-logs combo/model/search filter parity with getCallLogs", () => {
  // A failover winner of an embeddings combo: routed model differs from the requested combo.
  const comboRow = {
    id: "log-combo",
    status: 200,
    model: "ollama-local/embeddinggemma-2",
    requestedModel: "gemini-embedding-combo",
    provider: "ollama-local",
    comboName: "gemini-embedding-combo",
    comboStepId: "step-local-2",
    comboExecutionKey: "exec-local-2",
    correlationId: "corr-embed-1",
    path: "/v1/embeddings",
    error: null,
  };
  const plainRow = { ...comboRow, id: "log-plain", comboName: null, requestedModel: null };

  test("combo presence sentinels (1/true) match any named combo, not names containing '1'", () => {
    for (const combo of ["1", "true", true, " 1 ", "TRUE"]) {
      assert.equal(rowMatchesFilter(comboRow, { combo }), true, `combo=${String(combo)}`);
      assert.equal(rowMatchesFilter(plainRow, { combo }), false, `combo=${String(combo)} null`);
      assert.equal(rowMatchesFilter({ ...plainRow, comboName: "" }, { combo }), false);
    }
  });

  test("a named combo filter matches by substring and rejects other or missing combos", () => {
    assert.equal(rowMatchesFilter(comboRow, { combo: "gemini-embedding" }), true);
    assert.equal(
      rowMatchesFilter({ ...comboRow, comboName: "other-combo" }, { combo: "gemini-embedding" }),
      false
    );
    assert.equal(rowMatchesFilter(plainRow, { combo: "gemini-embedding" }), false);
  });

  test("model filter also matches the requested model (combo name)", () => {
    assert.equal(rowMatchesFilter(comboRow, { model: "gemini-embedding-combo" }), true);
    assert.equal(rowMatchesFilter(comboRow, { model: "embeddinggemma-2" }), true);
    assert.equal(rowMatchesFilter(plainRow, { model: "gemini-embedding-combo" }), false);
  });

  test("search matches requestedModel, comboStepId and comboExecutionKey", () => {
    const row = { ...comboRow, comboName: null, correlationId: null };
    assert.equal(rowMatchesFilter(row, { search: "gemini-embedding-combo" }), true);
    assert.equal(rowMatchesFilter(row, { search: "step-local-2" }), true);
    assert.equal(rowMatchesFilter(row, { search: "exec-local-2" }), true);
    assert.equal(rowMatchesFilter(row, { search: "-exec-local-2" }), false);
  });

  test("getCallLogs combo filter has the same semantics as rowMatchesFilter", async () => {
    const seeds = [
      { comboName: "gemini-embedding-combo", model: "ollama-local/embeddinggemma-2" },
      { comboName: "other-combo", model: "openai/text-embedding-3-small" },
      { comboName: null, model: "mistral/mistral-embed" },
    ];
    for (const seed of seeds) {
      await callLogs.saveCallLog({
        method: "POST",
        path: "/v1/embeddings",
        requestType: "embeddings",
        status: 200,
        provider: seed.model.split("/")[0],
        requestedModel: seed.comboName ?? seed.model,
        duration: 5,
        ...seed,
      });
    }
    const all = await callLogs.getCallLogs({ limit: 50 });
    assert.equal(all.length, 3);

    const cases: Array<[unknown, string[]]> = [
      ["1", ["gemini-embedding-combo", "other-combo"]],
      ["true", ["gemini-embedding-combo", "other-combo"]],
      [true, ["gemini-embedding-combo", "other-combo"]],
      ["gemini-embedding-combo", ["gemini-embedding-combo"]],
      ["gemini-embedding", ["gemini-embedding-combo"]],
      ["nonexistent-combo", []],
    ];
    for (const [combo, expected] of cases) {
      const sql = await callLogs.getCallLogs({ combo, limit: 50 });
      const names = sql.map((row: { comboName: string | null }) => row.comboName).sort();
      assert.deepEqual(names, expected, `getCallLogs combo=${String(combo)}`);
      const js = all.filter((row: unknown) => rowMatchesFilter(row, { combo }));
      assert.deepEqual(
        js.map((row: { comboName: string | null }) => row.comboName).sort(),
        expected,
        `rowMatchesFilter combo=${String(combo)}`
      );
    }

    const byRequested = await callLogs.getCallLogs({ model: "gemini-embedding-combo", limit: 50 });
    assert.deepEqual(
      byRequested.map((row: { model: string }) => row.model),
      ["ollama-local/embeddinggemma-2"]
    );
  });
});
