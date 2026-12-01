/**
 * Operator error rules + catch-all defaults must never weaken the connection
 * cooldown guards in `markAccountUnavailable`:
 *   - a shorter rule cooldown never shortens an active, longer cooldown;
 *   - a rule never overwrites a terminal status (banned / expired / credits_exhausted).
 * Also covers the runtime-settings normalizer and live `applyRuntimeSettings` wiring.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-op-rules-"));
process.env.DATA_DIR = TEST_DATA_DIR;

const core = await import("../../src/lib/db/core.ts");
const providersDb = await import("../../src/lib/db/providers.ts");
const { getProviderCredentials, markAccountUnavailable } =
  await import("../../src/sse/services/auth.ts");
const { clearAllModelLockouts, getModelLockoutInfo, isModelLocked } =
  await import("../../open-sse/services/accountFallback.ts");
const {
  getProviderErrorRuleMatch,
  hasOperatorRuleForProvider,
  setOperatorProviderErrorRules,
  setOperatorProviderErrorDefaults,
} = await import("../../open-sse/config/providerErrorRules.ts");
const { applyRuntimeSettings, buildRuntimeSettingsSnapshot, resetRuntimeSettingsStateForTests } =
  await import("../../src/lib/config/runtimeSettings.ts");

test.after(() => {
  clearAllModelLockouts();
  setOperatorProviderErrorRules(undefined);
  setOperatorProviderErrorDefaults(undefined);
  resetRuntimeSettingsStateForTests();
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const HOUR = 3_600_000;

async function createConnection(
  name: string,
  provider = "openai",
  overrides: Record<string, unknown> = {}
) {
  const conn = await providersDb.createProviderConnection({
    provider,
    authType: "apikey",
    apiKey: `${provider}-${name}-key`,
    isActive: true,
    testStatus: "active",
    name,
    ...overrides,
  });
  return (conn as { id: string }).id;
}

async function readConnection(id: string) {
  return (await providersDb.getProviderConnectionById(id)) as {
    rateLimitedUntil?: string | null;
    testStatus?: string | null;
  } | null;
}

test("a shorter operator rule never shortens an active longer cooldown", async () => {
  setOperatorProviderErrorRules({
    openai: [{ match: "acme_err_7731", scope: "connection", cooldownMs: 60_000 }],
  });
  setOperatorProviderErrorDefaults({ openai: { cooldownMs: 60_000 } });
  const id = await createConnection("op-rule never shorten");
  const longUntil = new Date(Date.now() + HOUR).toISOString();
  await providersDb.updateProviderConnection(id, { rateLimitedUntil: longUntil });

  await markAccountUnavailable(id, 429, '{"error":{"code":"acme_err_7731"}}', "openai");

  const after = await readConnection(id);
  assert.ok(
    new Date(String(after?.rateLimitedUntil)).getTime() >= new Date(longUntil).getTime() - 1_000,
    `cooldown must not shrink: expected >= ${longUntil}, got ${after?.rateLimitedUntil}`
  );
});

test("an operator rule or default never overwrites a terminal status", async () => {
  setOperatorProviderErrorRules({
    openai: [{ match: "acme_err_7731", scope: "connection", cooldownMs: 60_000 }],
  });
  setOperatorProviderErrorDefaults({ openai: { cooldownMs: 60_000 } });
  for (const terminal of ["banned", "expired", "credits_exhausted"]) {
    const id = await createConnection(`op-rule terminal ${terminal}`);
    await providersDb.updateProviderConnection(id, { testStatus: terminal });

    await markAccountUnavailable(id, 429, '{"error":{"code":"acme_err_7731"}}', "openai");
    await markAccountUnavailable(id, 503, "Service Unavailable", "openai");

    const after = await readConnection(id);
    assert.equal(after?.testStatus, terminal, `${terminal} must survive the operator rule`);
  }
});

test("runtime snapshot keeps match-only / status-only rules and drops malformed ones", () => {
  const snapshot = buildRuntimeSettingsSnapshot({
    providerErrorRules: {
      Acme: [
        { match: "acme_err_7731", scope: "connection" },
        { status: 429, scope: "model" },
        { match: "", scope: "model" },
        { scope: "model" },
        null,
      ],
    },
    providerErrorDefaults: {
      Acme: { cooldownMs: HOUR, scope: "model" },
      broken: { scope: "model" },
    },
  });
  assert.deepEqual(snapshot.providerErrorRules, {
    acme: [
      { match: "acme_err_7731", scope: "connection" },
      { status: 429, scope: "model" },
    ],
  });
  assert.deepEqual(snapshot.providerErrorDefaults, { acme: { cooldownMs: HOUR, scope: "model" } });
});

test("applyRuntimeSettings wires providerErrorDefaults live and clears them when removed", async () => {
  try {
    resetRuntimeSettingsStateForTests();
    setOperatorProviderErrorRules(undefined);
    setOperatorProviderErrorDefaults(undefined);

    assert.equal(hasOperatorRuleForProvider("acme"), false);
    assert.equal(getProviderErrorRuleMatch("acme", 503, null, "unavailable"), null);

    await applyRuntimeSettings(
      { providerErrorDefaults: { Acme: { cooldownMs: HOUR, scope: "model" } } },
      { force: true, source: "test" }
    );

    assert.equal(hasOperatorRuleForProvider("acme"), true);
    const applied = getProviderErrorRuleMatch("acme", 503, null, "unavailable");
    assert.ok(applied);
    assert.equal(applied.cooldownMs, HOUR);
    assert.equal(applied.scope, "model");
    assert.equal(applied.fromOperatorDefault, true);

    await applyRuntimeSettings({ providerErrorDefaults: null }, { force: true, source: "test" });

    assert.equal(hasOperatorRuleForProvider("acme"), false);
    assert.equal(getProviderErrorRuleMatch("acme", 503, null, "unavailable"), null);
  } finally {
    setOperatorProviderErrorDefaults(undefined);
    resetRuntimeSettingsStateForTests();
  }
});

test("scope=connection cools the whole connection on per-model-quota providers across non-quota reasons and excludes sibling models", async () => {
  try {
    clearAllModelLockouts();
    setOperatorProviderErrorRules({
      gemini: [
        { status: 503, scope: "connection", reason: "model_capacity", cooldownMs: 180_000 },
        { status: 500, scope: "connection", reason: "server_error", cooldownMs: 120_000 },
        { status: 403, scope: "connection", reason: "auth_error", cooldownMs: 240_000 },
      ],
      codex: [
        { status: 429, scope: "connection", reason: "rate_limit_exceeded", cooldownMs: 180_000 },
      ],
    });
    setOperatorProviderErrorDefaults(undefined);

    const gemA = await createConnection("gem-a", "gemini");
    const gemB = await createConnection("gem-b", "gemini");
    const gem500 = await createConnection("gem-500", "gemini");
    const gem403 = await createConnection("gem-403", "gemini");

    // 503/model_capacity on gemini-2.5-pro cools the entire connection gemA (not just the model).
    const res503 = await markAccountUnavailable(
      gemA,
      503,
      "Service Unavailable",
      "gemini",
      "gemini-2.5-pro"
    );
    assert.equal(res503.cooldownMs, 180_000);
    assert.equal(isModelLocked("gemini", gemA, "gemini-2.5-pro"), false);
    const gemAAfter = await readConnection(gemA);
    assert.equal(gemAAfter?.testStatus, "unavailable");
    assert.ok(gemAAfter?.rateLimitedUntil);

    // Sibling model on gemA is no longer eligible — selection rotates to gemB (or reports allRateLimited if only gemA).
    const onlyA = (await getProviderCredentials("gemini", null, [gemA], "gemini-2.5-flash")) as {
      allRateLimited?: boolean;
      cooldownScope?: string;
      connectionId?: string;
    } | null;
    assert.equal(onlyA?.allRateLimited, true);
    assert.equal(onlyA?.cooldownScope, "connection");
    assert.equal(onlyA?.connectionId, undefined);
    const chosen = await getProviderCredentials("gemini", null, [gemA, gemB], "gemini-2.5-flash");
    assert.equal((chosen as { connectionId?: string } | null)?.connectionId, gemB);

    // Bare 500 on gemini honors scope=connection instead of skipping cooldown.
    const res500 = await markAccountUnavailable(
      gem500,
      500,
      "Internal Server Error",
      "gemini",
      "gemini-2.5-pro"
    );
    assert.equal(res500.cooldownMs, 120_000);
    assert.equal(
      (
        (await getProviderCredentials("gemini", null, [gem500], "gemini-2.5-flash")) as {
          allRateLimited?: boolean;
        } | null
      )?.allRateLimited,
      true
    );

    // 403/auth_error on gemini honors scope=connection instead of per-model forbidden lockout.
    const res403 = await markAccountUnavailable(
      gem403,
      403,
      "Forbidden",
      "gemini",
      "gemini-2.5-pro"
    );
    assert.equal(res403.cooldownMs, 240_000);
    assert.equal(isModelLocked("gemini", gem403, "gemini-2.5-pro"), false);
    assert.equal(
      (
        (await getProviderCredentials("gemini", null, [gem403], "gemini-2.5-flash")) as {
          allRateLimited?: boolean;
        } | null
      )?.allRateLimited,
      true
    );

    // Codex 429 with scope=connection cools the whole connection instead of only one codex child scope.
    const codexConn = await createConnection("codex-a", "codex");
    const resCodex = await markAccountUnavailable(
      codexConn,
      429,
      "rate limit exceeded",
      "codex",
      "gpt-5.4-codex"
    );
    assert.equal(resCodex.cooldownMs, 180_000);
    assert.equal((await readConnection(codexConn))?.testStatus, "unavailable");
    assert.equal(
      (
        (await getProviderCredentials("codex", null, [codexConn], "gpt-5.3-codex-spark")) as {
          allRateLimited?: boolean;
        } | null
      )?.allRateLimited,
      true
    );
  } finally {
    clearAllModelLockouts();
    setOperatorProviderErrorRules(undefined);
    setOperatorProviderErrorDefaults(undefined);
  }
});

test("scope=model locks only the failing model with explicit configuredCooldownMs even on non-per-model-quota providers", async () => {
  try {
    clearAllModelLockouts();
    setOperatorProviderErrorRules({
      openai: [{ status: 429, match: "model_busy", scope: "model", cooldownMs: HOUR }],
    });
    setOperatorProviderErrorDefaults(undefined);

    const connId = await createConnection("openai-model-scope", "openai");
    const res = await markAccountUnavailable(
      connId,
      429,
      "model_busy right now",
      "openai",
      "gpt-5.4"
    );
    assert.equal(res.shouldFallback, true);
    assert.equal(res.cooldownMs, HOUR);

    // Connection stays active so sibling models remain eligible.
    const after = await readConnection(connId);
    assert.equal(after?.testStatus, "active");
    assert.equal(after?.rateLimitedUntil ?? null, null);

    const lockInfo = getModelLockoutInfo("openai", connId, "gpt-5.4");
    assert.ok(lockInfo, "failing model must be locked");
    assert.ok(
      lockInfo.remainingMs > HOUR - 5_000,
      `operator configuredCooldownMs (1h) must be honored, got ${lockInfo.remainingMs}ms`
    );
    assert.equal(isModelLocked("openai", connId, "gpt-4.1"), false);

    // Failing model is excluded; sibling model on the same credential stays eligible.
    const lockedCred = (await getProviderCredentials("openai", null, [connId], "gpt-5.4")) as {
      allRateLimited?: boolean;
      cooldownScope?: string;
      cooldownModel?: string;
      connectionId?: string;
    } | null;
    assert.equal(lockedCred?.allRateLimited, true);
    assert.equal(lockedCred?.cooldownScope, "model");
    assert.equal(lockedCred?.cooldownModel, "gpt-5.4");
    assert.equal(lockedCred?.connectionId, undefined);
    const siblingCred = await getProviderCredentials("openai", null, [connId], "gpt-4.1");
    assert.equal((siblingCred as { connectionId?: string } | null)?.connectionId, connId);
  } finally {
    clearAllModelLockouts();
    setOperatorProviderErrorRules(undefined);
    setOperatorProviderErrorDefaults(undefined);
  }
});

test("scope=provider cools sibling connections of the same provider while preserving terminal and non-shortening guards", async () => {
  try {
    clearAllModelLockouts();
    setOperatorProviderErrorRules({
      "scope-prov-test": [{ status: 529, scope: "provider", cooldownMs: 300_000 }],
    });
    setOperatorProviderErrorDefaults(undefined);

    const primary = await createConnection("prov-primary", "scope-prov-test");
    const activeSibling = await createConnection("prov-sibling-active", "scope-prov-test");
    const terminalSibling = await createConnection("prov-sibling-banned", "scope-prov-test", {
      testStatus: "banned",
    });
    const longCooldownSibling = await createConnection("prov-sibling-long", "scope-prov-test");
    const longUntil = new Date(Date.now() + 2 * HOUR).toISOString();
    await providersDb.updateProviderConnection(longCooldownSibling, {
      rateLimitedUntil: longUntil,
      testStatus: "unavailable",
    });
    const unrelatedProviderConn = await createConnection("other-provider", "anthropic");

    const res = await markAccountUnavailable(
      primary,
      529,
      "Upstream overloaded 529",
      "scope-prov-test",
      "model-a"
    );
    assert.equal(res.shouldFallback, true);
    assert.equal(res.cooldownMs, 300_000);

    // Primary and active sibling are both cooled; neither is eligible anymore.
    assert.equal((await readConnection(primary))?.testStatus, "unavailable");
    assert.equal((await readConnection(activeSibling))?.testStatus, "unavailable");
    assert.ok((await readConnection(activeSibling))?.rateLimitedUntil);
    const providerCred = (await getProviderCredentials(
      "scope-prov-test",
      null,
      [primary, activeSibling, terminalSibling, longCooldownSibling],
      "model-b"
    )) as { allRateLimited?: boolean; connectionId?: string } | null;
    assert.equal(providerCred?.allRateLimited, true);
    assert.equal(providerCred?.connectionId, undefined);

    // Terminal sibling status is never overwritten.
    assert.equal((await readConnection(terminalSibling))?.testStatus, "banned");

    // Longer existing cooldown on sibling is never shortened.
    const longAfter = await readConnection(longCooldownSibling);
    assert.ok(
      new Date(String(longAfter?.rateLimitedUntil)).getTime() >=
        new Date(longUntil).getTime() - 1_000,
      `sibling cooldown must not shrink: expected >= ${longUntil}, got ${longAfter?.rateLimitedUntil}`
    );

    // Unrelated provider stays active and eligible.
    assert.equal((await readConnection(unrelatedProviderConn))?.testStatus, "active");
    const otherCred = await getProviderCredentials(
      "anthropic",
      null,
      [unrelatedProviderConn],
      "claude-sonnet-4"
    );
    assert.equal(
      (otherCred as { connectionId?: string } | null)?.connectionId,
      unrelatedProviderConn
    );
  } finally {
    clearAllModelLockouts();
    setOperatorProviderErrorRules(undefined);
    setOperatorProviderErrorDefaults(undefined);
  }
});
