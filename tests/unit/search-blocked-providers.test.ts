import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-search-blocked-test-"));
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.API_KEY_SECRET = process.env.API_KEY_SECRET || "search-blocked-test-secret";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

const core = await import("../../src/lib/db/core.ts");
const providers = await import("../../src/lib/db/providers.ts");
const { getSettings, updateSettings } = await import("../../src/lib/db/settings.ts");
const { GET, POST } = await import("../../src/app/api/v1/search/route.ts");
const { isProviderBlockedByIdOrAlias } = await import("../../src/shared/utils/noAuthProviders.ts");

test.after(() => {
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test("GET /v1/search excludes blocked search providers", async () => {
  await updateSettings({ blockedProviders: ["brave-search"] });

  const response = await GET();
  const data = await response.json();

  const providerIds = data.data.map((p: { id: string }) => p.id);
  assert.equal(providerIds.includes("brave-search"), false);
});

test("POST /v1/search rejects explicit blocked search provider with 403", async () => {
  await updateSettings({ blockedProviders: ["brave-search"] });

  const req = new Request("http://localhost:20128/v1/search", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ query: "test query", provider: "brave-search" }),
  });

  const response = await POST(req);
  assert.equal(response.status, 403);
  const data = await response.json();
  assert.match(data.error.message, /blocked by security policy/i);
});

test("isProviderBlockedByIdOrAlias resolves full bidirectional provider alias graph", () => {
  // Codex search <-> codex <-> cx
  assert.equal(isProviderBlockedByIdOrAlias("codex-search", ["cx"]), true);
  assert.equal(isProviderBlockedByIdOrAlias("codex_search", ["cx"]), true);
  assert.equal(isProviderBlockedByIdOrAlias("codex-search", ["codex"]), true);
  assert.equal(isProviderBlockedByIdOrAlias("codex_search", ["codex"]), true);
  assert.equal(isProviderBlockedByIdOrAlias("cx", ["codex"]), true);
  assert.equal(isProviderBlockedByIdOrAlias("codex", ["cx"]), true);

  // xAI OAuth <-> xao
  assert.equal(isProviderBlockedByIdOrAlias("xai-oauth", ["xao"]), true);
  assert.equal(isProviderBlockedByIdOrAlias("xao", ["xai-oauth"]), true);

  // Perplexity search <-> pplx-search <-> perplexity <-> pplx
  assert.equal(isProviderBlockedByIdOrAlias("perplexity-search", ["pplx"]), true);
  assert.equal(isProviderBlockedByIdOrAlias("pplx-search", ["pplx"]), true);
  assert.equal(isProviderBlockedByIdOrAlias("pplx-search", ["perplexity"]), true);

  // Blocking codex-search must NOT block codex or cx chat
  assert.equal(isProviderBlockedByIdOrAlias("codex", ["codex-search"]), false);
  assert.equal(isProviderBlockedByIdOrAlias("cx", ["codex-search"]), false);
  assert.equal(isProviderBlockedByIdOrAlias("codex", ["codex_search"]), false);
});

test("destructive codex-search unit suites unconditionally isolate DATA_DIR and preserve pre-set sentinel DB", async () => {
  const sentinelConn = await providers.createProviderConnection({
    provider: "brave-search",
    authType: "apikey",
    name: "sentinel-preserve-me",
    apiKey: "sentinel-secret-key",
    isActive: true,
    testStatus: "active",
  });
  await updateSettings({ blockedProviders: ["sentinel-provider"] });
  core.resetDbInstance();

  const targets: Array<{ file: string; pattern: string }> = [
    {
      file: "tests/unit/codex-search-scope-policy.test.ts",
      pattern: "^P1-2: executeWebSearch & /v1/search reject explicit codex-search",
    },
    {
      file: "tests/unit/codex-search-routing.test.ts",
      pattern: "^without Codex credentials last-resort search still uses DuckDuckGo$",
    },
    {
      file: "tests/unit/codex-search-isolation.test.ts",
      pattern: "^Codex search abort returns 504 without changing parent health or chat$",
    },
  ];

  for (const { file, pattern } of targets) {
    const childEnv: NodeJS.ProcessEnv = { ...process.env, DATA_DIR: TEST_DATA_DIR };
    delete childEnv.NODE_TEST_CONTEXT;

    const result = spawnSync(
      process.execPath,
      [
        "--import",
        "tsx/esm",
        "--test",
        "--test-reporter=tap",
        `--test-name-pattern=${pattern}`,
        file,
      ],
      {
        cwd: REPO_ROOT,
        env: childEnv,
        encoding: "utf8",
      }
    );
    assert.equal(
      result.status,
      0,
      `${file} failed under pre-set DATA_DIR (exit=${result.status}):\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`
    );
    assert.match(
      result.stdout,
      /# pass [1-9]\d*/,
      `${file} did not execute any passing tests:\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`
    );
    assert.doesNotMatch(
      result.stderr,
      /skipping running files/i,
      `${file} skipped running test files:\nstderr:\n${result.stderr}`
    );
    assert.equal(
      result.stdout.includes(`DATA_DIR=${TEST_DATA_DIR}`),
      false,
      `${file} unexpectedly opened pre-set TEST_DATA_DIR (${TEST_DATA_DIR}):\nstdout:\n${result.stdout}`
    );
  }

  // Re-open the sentinel DB and verify both provider_connections and blockedProviders are untouched
  const reloadedConn = await providers.getProviderConnectionById(String(sentinelConn.id));
  assert.ok(reloadedConn, "sentinel provider_connections row must survive child test suites");
  assert.equal(reloadedConn.name, "sentinel-preserve-me");
  assert.equal(reloadedConn.apiKey, "sentinel-secret-key");

  const reloadedSettings = await getSettings();
  assert.deepEqual(reloadedSettings.blockedProviders, ["sentinel-provider"]);
});
