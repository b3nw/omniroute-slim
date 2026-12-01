// A local-CLI validation probe (Auggie, Qoder PAT) refused for a remote caller ran no
// credential check, so the connection test must treat it as a neutral skip: no
// `testStatus: "error"`, no 30s cooldown. A real local CLI failure stays a failure.
//
// A skipped probe (locality refusal, unsupported provider, exclusive lease) may activate
// only a row POST /api/providers just inserted, and only through an atomic compare-and-set
// on the single-use onboardingToken createProviderConnection minted for it. Every
// updateProviderConnection write revokes the token, so an operator disable or edit — before
// the probe, during it, or in the same millisecond as creation — always wins. Re-adding an
// existing credential (upsert) mints no token and keeps the row's own active/disabled state.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { makeManagementSessionRequest } from "../helpers/managementSession.ts";

const TEST_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-local-cli-skip-"));
process.env.DATA_DIR = TEST_DIR;
process.env.API_KEY_SECRET = "local-cli-skip-test-secret";
process.env.DISABLE_SQLITE_AUTO_BACKUP = "true";
process.env.OMNIROUTE_DISABLE_CREDENTIAL_HEALTH_CHECK = "true";
process.env.QODER_CLI_CONFIG_DIR = path.join(TEST_DIR, "qoder-config");

const MARKER = path.join(TEST_DIR, "spawned");
const FAKE_AUGGIE = path.join(TEST_DIR, "auggie");
fs.writeFileSync(FAKE_AUGGIE, `#!/bin/sh\ntouch "${MARKER}"\necho "denied" >&2\nexit 1\n`, {
  mode: 0o755,
});
const FAKE_QODER = path.join(TEST_DIR, "qodercli");
fs.writeFileSync(FAKE_QODER, `#!/bin/sh\ntouch "${MARKER}"\necho "[]"\n`, { mode: 0o755 });

const savedAuggieBin = process.env.AUGGIE_BIN;
const savedQoderBin = process.env.CLI_QODER_BIN;
process.env.AUGGIE_BIN = FAKE_AUGGIE;
process.env.CLI_QODER_BIN = FAKE_QODER;

const originalFetch = globalThis.fetch;

const core = await import("../../src/lib/db/core.ts");
const providersDb = await import("../../src/lib/db/providers.ts");
const readCache = await import("../../src/lib/db/readCache.ts");
const leases = await import("../../src/lib/db/exclusiveConnectionLeases.ts");
const providersRoute = await import("../../src/app/api/providers/route.ts");
const { testSingleConnection } = await import("../../src/app/api/providers/[id]/test/route.ts");

// No registry entry and no compatible/specialty validator: validateProviderApiKey reports
// `unsupported` deterministically with no network call.
const UNSUPPORTED_PROVIDER = "totally-unregistered-test-provider-skip";
// One lease per owner (lease_owner_hash is unique), so each leased connection gets its own.
const leaseOwner = (n: number) => `vlo_${"S".repeat(42)}${n}`;

test.after(() => {
  globalThis.fetch = originalFetch;
  if (savedAuggieBin === undefined) delete process.env.AUGGIE_BIN;
  else process.env.AUGGIE_BIN = savedAuggieBin;
  if (savedQoderBin === undefined) delete process.env.CLI_QODER_BIN;
  else process.env.CLI_QODER_BIN = savedQoderBin;
  core.resetDbInstance();
  fs.rmSync(TEST_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test.beforeEach(() => fs.rmSync(MARKER, { force: true }));
test.afterEach(() => {
  globalThis.fetch = originalFetch;
});

type SkipResult = {
  valid: boolean;
  skipped?: boolean;
  unsupported?: boolean;
  error?: string;
  diagnosis?: { code?: string } | null;
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// createProviderConnection dedupes apikey rows by provider + apiKey, so suffix every key
// to guarantee each test gets a fresh, pristine row instead of a merge into an earlier one.
let keyCounter = 0;
function uniqueKey(apiKey?: string) {
  return apiKey ? `${apiKey}-${++keyCounter}` : undefined;
}

function creationPayload(provider: string, name: string, apiKey?: string, testStatus = "unknown") {
  // Mirrors what POST /api/providers persists for a new connection.
  return {
    provider,
    authType: "apikey",
    name,
    ...(apiKey ? { apiKey } : {}),
    isActive: false,
    testStatus,
  };
}

// A brand-new row created inactive, as POST /api/providers does, plus its creation token.
async function createInitial(
  provider: string,
  name: string,
  apiKey?: string,
  testStatus = "unknown"
) {
  const created = (await providersDb.createProviderConnection(
    creationPayload(provider, name, uniqueKey(apiKey), testStatus)
  )) as { id: string; onboardingToken?: unknown };
  assert.equal(typeof created.onboardingToken, "string", "a new inactive row carries a token");
  return { id: String(created.id), onboardingToken: String(created.onboardingToken) };
}

async function createInactive(
  provider: string,
  name: string,
  apiKey?: string,
  testStatus = "unknown"
) {
  return (await createInitial(provider, name, apiKey, testStatus)).id;
}

// An operator disable lands on a later millisecond than creation, so it is a real edit.
async function operatorDisable(id: string, extra: Record<string, unknown> = {}) {
  await sleep(5);
  await providersDb.updateProviderConnection(id, { isActive: false, ...extra });
}

async function readRow(id: string) {
  return (await providersDb.getProviderConnectionById(id)) as Record<string, unknown>;
}

async function readToken(id: string) {
  const psd = (await readRow(id)).providerSpecificData as Record<string, unknown> | undefined;
  return psd?.onboardingToken;
}

async function readHealth(id: string) {
  const row = await readRow(id);
  return {
    isActive: row.isActive,
    testStatus: row.testStatus,
    lastError: row.lastError ?? null,
    lastTested: row.lastTested ?? null,
    rateLimitedUntil: row.rateLimitedUntil ?? null,
  };
}

function assertNeutral(
  before: Awaited<ReturnType<typeof readHealth>>,
  after: Awaited<ReturnType<typeof readHealth>>
) {
  assert.equal(after.testStatus, before.testStatus, "credential health stays neutral");
  assert.equal(after.lastError, before.lastError);
  assert.equal(after.lastTested, before.lastTested);
  assert.equal(after.rateLimitedUntil, before.rateLimitedUntil, "no cooldown for a skip");
}

async function waitFor(predicate: () => Promise<boolean>, label: string, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await sleep(10);
  }
  assert.fail(`timed out waiting for: ${label}`);
}

const LOCAL_CLI_PROVIDERS = [
  { provider: "auggie", apiKey: undefined },
  { provider: "qoder", apiKey: "pt-test-personal-access-token" },
];

// Every skip reason that reaches the activation decision (the lease skip returns earlier).
const ACTIVATABLE_SKIPS = [
  ...LOCAL_CLI_PROVIDERS.map(({ provider, apiKey }) => ({
    label: `${provider} remote-refused CLI probe`,
    provider,
    apiKey,
    localCli: true,
  })),
  {
    label: "unsupported provider",
    provider: UNSUPPORTED_PROVIDER,
    apiKey: "sk-unsupported-skip",
    localCli: false,
  },
];

for (const { provider, apiKey } of LOCAL_CLI_PROVIDERS) {
  test(`${provider}: a remote-refused CLI probe is a neutral skip reported to the caller`, async () => {
    const { id, onboardingToken } = await createInitial(provider, `${provider} remote`, apiKey);
    const before = await readHealth(id);

    const result = (await testSingleConnection(id, undefined, {
      allowLocalSpawn: false,
      isInitialConnection: true,
      onboardingToken,
    })) as SkipResult;

    assert.equal(fs.existsSync(MARKER), false, "the local CLI must not be executed");
    assert.equal(result.valid, false);
    assert.equal(result.skipped, true, "locality refusal must be reported as skipped");
    assert.equal(result.diagnosis?.code, "unsupported");
    assert.match(String(result.error), /local/i, "the locality reason reaches the caller");

    const after = await readHealth(id);
    assert.equal(after.isActive, true, "a newly created connection is activated");
    assertNeutral(before, after);
    assert.equal(after.testStatus, "unknown");
    assert.equal(after.lastTested, null);
    assert.equal(after.rateLimitedUntil, null);
  });
}

// "unknown" is the API default; "active" is what the dashboard (AddApiKeyModal) actually sends.
const CREATION_STATUSES = ["unknown", "active"];

for (const { label, provider, apiKey, localCli } of ACTIVATABLE_SKIPS) {
  const spawnOpt = localCli ? { allowLocalSpawn: false } : {};

  for (const creationStatus of CREATION_STATUSES) {
    const variant = `${label} (created testStatus:${creationStatus})`;

    test(`${variant}: activates a newly created initial connection and consumes its token`, async () => {
      const { id, onboardingToken } = await createInitial(
        provider,
        `${variant} initial`,
        apiKey,
        creationStatus
      );
      const before = await readHealth(id);
      assert.equal(before.isActive, false);
      assert.equal(await readToken(id), onboardingToken);

      const result = (await testSingleConnection(id, undefined, {
        ...spawnOpt,
        isInitialConnection: true,
        onboardingToken,
      })) as SkipResult;

      assert.equal(result.skipped, true);
      if (localCli) assert.equal(fs.existsSync(MARKER), false, "local CLI never executed");
      const after = await readHealth(id);
      assert.equal(after.isActive, true);
      assertNeutral(before, after);
      assert.equal(after.testStatus, creationStatus, "creation testStatus is preserved");
      assert.equal(await readToken(id), undefined, "the token is single-use");
    });

    for (const isInitialConnection of [false, undefined]) {
      test(`${variant}: isInitialConnection=${isInitialConnection} never activates a pristine row`, async () => {
        const { id, onboardingToken } = await createInitial(
          provider,
          `${variant} provenance ${isInitialConnection}`,
          apiKey,
          creationStatus
        );
        const before = await readHealth(id);

        // Even holding the right token, a non-initial caller cannot activate.
        const result = (await testSingleConnection(id, undefined, {
          ...spawnOpt,
          isInitialConnection,
          onboardingToken,
        })) as SkipResult;

        assert.equal(result.skipped, true);
        if (localCli) assert.equal(fs.existsSync(MARKER), false, "local CLI never executed");
        const after = await readHealth(id);
        assert.equal(after.isActive, false, "only the initial auto-test may activate");
        assertNeutral(before, after);
      });
    }

    test(`${variant}: an initial caller without the row's token never activates it`, async () => {
      const id = await createInactive(provider, `${variant} tokenless`, apiKey, creationStatus);
      const before = await readHealth(id);

      for (const onboardingToken of [undefined, "", "not-this-rows-token"]) {
        const result = (await testSingleConnection(id, undefined, {
          ...spawnOpt,
          isInitialConnection: true,
          onboardingToken,
        })) as SkipResult;
        assert.equal(result.skipped, true);
        const after = await readHealth(id);
        assert.equal(after.isActive, false, `onboardingToken=${JSON.stringify(onboardingToken)}`);
        assertNeutral(before, after);
      }
    });

    test(`${variant}: an operator disable before the probe is not overridden`, async () => {
      const { id, onboardingToken } = await createInitial(
        provider,
        `${variant} disabled first`,
        apiKey,
        creationStatus
      );
      await operatorDisable(id);
      assert.equal(await readToken(id), undefined, "the disable revoked the token");
      const before = await readHealth(id);

      const result = (await testSingleConnection(id, undefined, {
        ...spawnOpt,
        isInitialConnection: true,
        onboardingToken,
      })) as SkipResult;

      assert.equal(result.skipped, true);
      const after = await readHealth(id);
      assert.equal(after.isActive, false, "operator disable wins");
      assertNeutral(before, after);
    });

    test(`${variant}: a same-millisecond operator disable is not overridden`, async () => {
      const { id, onboardingToken } = await createInitial(
        provider,
        `${variant} same tick`,
        apiKey,
        creationStatus
      );
      await providersDb.updateProviderConnection(id, { isActive: false });
      // Reproduce the disable landing in the creation clock tick: updatedAt === createdAt,
      // still inactive and never tested — exactly what a timestamp-only guard reads as
      // "untouched since creation". Only the revoked token tells the edit apart.
      core
        .getDbInstance()
        .prepare("UPDATE provider_connections SET updated_at = created_at WHERE id = ?")
        .run(id);
      readCache.invalidateDbCache("connections");
      const row = await readRow(id);
      assert.equal(row.updatedAt, row.createdAt);
      assert.equal(row.isActive, false);
      assert.equal(row.lastTested ?? null, null);
      assert.equal(await readToken(id), undefined);
      const before = await readHealth(id);

      const result = (await testSingleConnection(id, undefined, {
        ...spawnOpt,
        isInitialConnection: true,
        onboardingToken,
      })) as SkipResult;

      assert.equal(result.skipped, true);
      const after = await readHealth(id);
      assert.equal(after.isActive, false, "a same-tick operator disable wins");
      assertNeutral(before, after);
    });

    test(`${variant}: an operator disable during the probe is not overridden`, async () => {
      const { id, onboardingToken } = await createInitial(
        provider,
        `${variant} in flight`,
        apiKey,
        creationStatus
      );

      // Whether the disable lands before the probe's snapshot, between snapshot and CAS, or
      // after the CAS, the outcome is the same: the disable revokes the token (or overwrites
      // the activation), so the row ends disabled under every interleaving.
      const probe = testSingleConnection(id, undefined, {
        ...spawnOpt,
        isInitialConnection: true,
        onboardingToken,
      });
      await providersDb.updateProviderConnection(id, { isActive: false });
      const result = (await probe) as SkipResult;

      assert.equal(result.skipped, true);
      const after = await readHealth(id);
      assert.equal(after.isActive, false, "operator disable wins");
      assert.equal(after.testStatus, creationStatus);
    });
  }

  for (const testStatus of ["active", "error"]) {
    test(`${label}: leaves a previously tested (${testStatus}) disabled connection disabled`, async () => {
      const { id, onboardingToken } = await createInitial(
        provider,
        `${label} tested ${testStatus}`,
        apiKey
      );
      await operatorDisable(id, {
        testStatus,
        lastTested: new Date().toISOString(),
        ...(testStatus === "error" ? { lastError: "earlier failure" } : {}),
      });
      const before = await readHealth(id);

      for (const isInitialConnection of [undefined, false, true]) {
        const result = (await testSingleConnection(id, undefined, {
          ...spawnOpt,
          isInitialConnection,
          onboardingToken,
        })) as SkipResult;
        assert.equal(result.skipped, true);
        const after = await readHealth(id);
        assert.equal(after.isActive, false, `isInitialConnection=${isInitialConnection}`);
        assertNeutral(before, after);
      }
      if (localCli) assert.equal(fs.existsSync(MARKER), false, "local CLI never executed");
    });
  }

  test(`${label}: leaves a never-tested, explicitly disabled connection disabled`, async () => {
    const { id, onboardingToken } = await createInitial(
      provider,
      `${label} never-tested disabled`,
      apiKey
    );
    await operatorDisable(id);
    const before = await readHealth(id);
    assert.equal(before.testStatus, "unknown");
    assert.equal(before.lastTested, null);

    // Even a caller claiming initial provenance with the creation token cannot override an
    // operator edit.
    for (const isInitialConnection of [undefined, false, true]) {
      const result = (await testSingleConnection(id, undefined, {
        ...spawnOpt,
        isInitialConnection,
        onboardingToken,
      })) as SkipResult;
      assert.equal(result.skipped, true);
      const after = await readHealth(id);
      assert.equal(after.isActive, false, `isInitialConnection=${isInitialConnection}`);
      assertNeutral(before, after);
    }
  });

  test(`${label}: leaves a healthy active connection active with neutral health`, async () => {
    const { id, onboardingToken } = await createInitial(provider, `${label} healthy`, apiKey);
    await providersDb.updateProviderConnection(id, { isActive: true });
    const before = await readHealth(id);

    for (const isInitialConnection of [undefined, false, true]) {
      const result = (await testSingleConnection(id, undefined, {
        ...spawnOpt,
        isInitialConnection,
        onboardingToken,
      })) as SkipResult;
      assert.equal(result.skipped, true);
      const after = await readHealth(id);
      assert.equal(after.isActive, true);
      assertNeutral(before, after);
    }
  });

  test(`${label}: an out-of-band disable after the probe's snapshot is caught by the CAS`, async () => {
    const { id, onboardingToken } = await createInitial(provider, `${label} post-snapshot`, apiKey);
    // Prime the read cache with the pristine row the probe will snapshot, then disable the
    // row behind the cache's back with a raw write that bypasses updateProviderConnection
    // (so the token survives): the CAS still refuses on the changed updated_at.
    assert.ok(await readCache.getCachedProviderConnectionById(id));
    await sleep(5);
    core
      .getDbInstance()
      .prepare("UPDATE provider_connections SET is_active = 0, updated_at = ? WHERE id = ?")
      .run(new Date().toISOString(), id);
    assert.equal(await readToken(id), onboardingToken);

    const result = (await testSingleConnection(id, undefined, {
      ...spawnOpt,
      isInitialConnection: true,
      onboardingToken,
    })) as SkipResult;

    assert.equal(result.skipped, true);
    assert.equal((await readHealth(id)).isActive, false, "operator disable wins");
  });
}

test("the activation CAS refuses a disable landing between the probe's snapshot and its write", async () => {
  const { id, onboardingToken } = await createInitial(
    UNSUPPORTED_PROVIDER,
    "cas toctou",
    "sk-cas-toctou"
  );
  // The snapshot testSingleConnection took when the probe started.
  const snapshot = await readRow(id);
  await providersDb.updateProviderConnection(id, { isActive: false });

  const activated = await providersDb.activateInitialConnectionIfUnchanged(id, {
    onboardingToken,
    createdAt: snapshot.createdAt as string,
    updatedAt: snapshot.updatedAt as string,
    testStatus: snapshot.testStatus as string,
  });

  assert.equal(activated, false, "0 rows changed");
  assert.equal((await readHealth(id)).isActive, false);
});

test("the activation CAS applies once and is single-use", async () => {
  const { id, onboardingToken } = await createInitial(
    UNSUPPORTED_PROVIDER,
    "cas single use",
    "sk-cas-single-use",
    "active"
  );
  const snapshot = await readRow(id);
  const expected = {
    onboardingToken,
    createdAt: snapshot.createdAt as string,
    updatedAt: snapshot.updatedAt as string,
    testStatus: snapshot.testStatus as string,
  };

  assert.equal(await providersDb.activateInitialConnectionIfUnchanged(id, expected), true);
  assert.equal((await readHealth(id)).isActive, true);
  assert.equal(await readToken(id), undefined, "the token is removed atomically");

  // An operator disables the activated row; replaying the consumed token cannot undo that.
  await operatorDisable(id);
  assert.equal(await providersDb.activateInitialConnectionIfUnchanged(id, expected), false);
  assert.equal((await readHealth(id)).isActive, false);
});

test("rows created active carry no onboarding token", async () => {
  const created = (await providersDb.createProviderConnection({
    provider: UNSUPPORTED_PROVIDER,
    authType: "apikey",
    name: "created active",
    apiKey: uniqueKey("sk-created-active"),
    isActive: true,
  })) as { id: string; onboardingToken?: unknown };

  assert.equal(created.onboardingToken, undefined);
  assert.equal(await readToken(String(created.id)), undefined);
});

for (const { label, provider, apiKey, localCli } of ACTIVATABLE_SKIPS) {
  const spawnOpt = localCli ? { allowLocalSpawn: false } : {};

  for (const existingActive of [true, false]) {
    const state = existingActive ? "active" : "disabled";

    test(`${label}: re-adding an existing ${state} connection keeps it ${state}`, async () => {
      const key = uniqueKey(apiKey);
      const name = `${label} upsert ${state}`;
      const created = (await providersDb.createProviderConnection(
        creationPayload(provider, name, key)
      )) as { id: string; onboardingToken: string };
      const id = String(created.id);
      await sleep(5);
      await providersDb.updateProviderConnection(id, { isActive: existingActive });

      // The same creation payload POST /api/providers sends (isActive: false) hits the row.
      const upserted = (await providersDb.createProviderConnection(
        creationPayload(provider, name, key)
      )) as { id: string; isActive?: unknown; onboardingToken?: unknown };

      assert.equal(String(upserted.id), id, "the existing row is updated, not duplicated");
      assert.equal(upserted.onboardingToken, undefined, "an upsert mints no token");
      assert.equal(upserted.isActive, existingActive, "the creation default does not overwrite");
      assert.equal(await readToken(id), undefined);
      const before = await readHealth(id);
      assert.equal(before.isActive, existingActive);

      // POST /api/providers tests an upserted row without initial provenance.
      for (const options of [
        { isInitialConnection: false },
        // Even a caller replaying the original creation token cannot flip it.
        { isInitialConnection: true, onboardingToken: created.onboardingToken },
      ]) {
        const result = (await testSingleConnection(id, undefined, {
          ...spawnOpt,
          ...options,
        })) as SkipResult;
        assert.equal(result.skipped, true);
        if (localCli) assert.equal(fs.existsSync(MARKER), false, "local CLI never executed");
        const after = await readHealth(id);
        assert.equal(after.isActive, existingActive, JSON.stringify(options));
        assertNeutral(before, after);
      }
    });
  }

  test(`${label}: re-adding a never-probed row revokes its pending creation token`, async () => {
    const key = uniqueKey(apiKey);
    const name = `${label} upsert pending`;
    const created = (await providersDb.createProviderConnection(
      creationPayload(provider, name, key)
    )) as { id: string; onboardingToken: string };
    const id = String(created.id);

    await providersDb.createProviderConnection(creationPayload(provider, name, key));
    assert.equal(await readToken(id), undefined);

    const result = (await testSingleConnection(id, undefined, {
      ...spawnOpt,
      isInitialConnection: true,
      onboardingToken: created.onboardingToken,
    })) as SkipResult;
    assert.equal(result.skipped, true);
    assert.equal((await readHealth(id)).isActive, false);
  });
}

test("an explicit isActive:true re-add (OAuth re-login, imports) still reactivates", async () => {
  const key = uniqueKey("sk-explicit-reactivate");
  const name = "explicit reactivate";
  const created = (await providersDb.createProviderConnection(
    creationPayload(UNSUPPORTED_PROVIDER, name, key)
  )) as { id: string };
  await operatorDisable(String(created.id));

  const upserted = (await providersDb.createProviderConnection({
    ...creationPayload(UNSUPPORTED_PROVIDER, name, key),
    isActive: true,
  })) as { isActive?: unknown };

  assert.equal(upserted.isActive, true);
  assert.equal((await readHealth(String(created.id))).isActive, true);
});

// End to end through the real route: no peer-locality header, so the qoder PAT probe is
// refused as remote — a skip — and the auto-test runs fire-and-forget after the 201.
async function postProvider(name: string, apiKey: string) {
  const response = await providersRoute.POST(
    await makeManagementSessionRequest("http://localhost/api/providers", {
      method: "POST",
      body: { provider: "qoder", apiKey, name, testStatus: "active" },
    })
  );
  assert.equal(response.status, 201);
  const body = (await response.json()) as { connection: Record<string, unknown> };
  assert.equal(body.connection.onboardingToken, undefined, "the token is never echoed");
  assert.equal(
    (body.connection.providerSpecificData as Record<string, unknown> | undefined)?.onboardingToken,
    undefined
  );
  return String(body.connection.id);
}

test("POST /api/providers: a new connection activates, and re-adds keep their state", async () => {
  const apiKey = String(uniqueKey("pt-route-personal-access-token"));
  const name = "qoder route e2e";

  const id = await postProvider(name, apiKey);
  await waitFor(async () => (await readHealth(id)).isActive === true, "initial activation");
  assert.equal(await readToken(id), undefined);
  assert.equal(fs.existsSync(MARKER), false, "the local CLI never ran for a remote caller");

  // Existing active row re-added: stays active.
  assert.equal(await postProvider(name, apiKey), id);
  assert.equal(await readToken(id), undefined, "no token, so no probe can flip the row");
  await sleep(50);
  assert.equal((await readHealth(id)).isActive, true, "re-adding keeps it routable");

  // Existing disabled row re-added: stays disabled.
  await operatorDisable(id);
  assert.equal(await postProvider(name, apiKey), id);
  assert.equal(await readToken(id), undefined, "no token, so no probe can flip the row");
  await sleep(50);
  assert.equal((await readHealth(id)).isActive, false, "re-adding keeps the operator disable");
});

test("unsupported provider: the skip is reported as unsupported", async () => {
  const { id, onboardingToken } = await createInitial(
    UNSUPPORTED_PROVIDER,
    "unsupported report",
    "sk-unsupported"
  );

  const result = (await testSingleConnection(id, undefined, {
    isInitialConnection: true,
    onboardingToken,
  })) as SkipResult;

  assert.equal(result.valid, false);
  assert.equal(result.skipped, true);
  assert.equal(result.diagnosis?.code, "unsupported");
});

test("exclusive lease skip never activates and never mutates health", async () => {
  const inactive = await createInitial(UNSUPPORTED_PROVIDER, "leased inactive", "sk-leased-1");
  const active = await createInitial(UNSUPPORTED_PROVIDER, "leased active", "sk-leased-2");
  await providersDb.updateProviderConnection(active.id, { isActive: true });
  // The dashboard's real creation payload (testStatus "active") is not activated either.
  const dashboard = await createInitial(
    UNSUPPORTED_PROVIDER,
    "leased dashboard",
    "sk-leased-3",
    "active"
  );

  for (const [n, { id, onboardingToken }, expectedActive] of [
    [1, inactive, false],
    [2, active, true],
    [3, dashboard, false],
  ] as const) {
    const acquired = leases.acquireExclusiveConnectionLease({
      leaseOwnerId: leaseOwner(n),
      apiKeyId: `managed-key-${id}`,
      provider: UNSUPPORTED_PROVIDER,
      connectionId: id,
    });
    assert.equal(acquired.kind, "ACQUIRED");
    const before = await readHealth(id);

    for (const isInitialConnection of [undefined, false, true]) {
      const result = (await testSingleConnection(id, undefined, {
        isInitialConnection,
        onboardingToken,
      })) as SkipResult;
      assert.equal(result.skipped, true);
      assert.equal(result.diagnosis?.code, "exclusive_lease_active");
      const after = await readHealth(id);
      assert.equal(after.isActive, expectedActive, `isInitialConnection=${isInitialConnection}`);
      assertNeutral(before, after);
    }
  }
});

test("a valid probe activates the connection and marks it active", async () => {
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ data: [{ id: "available-model" }] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    })) as typeof fetch;
  const id = await createInactive("openai", "openai valid", "sk-valid-probe");
  await operatorDisable(id);

  const result = (await testSingleConnection(id, undefined, {
    isInitialConnection: false,
  })) as SkipResult;

  assert.equal(result.valid, true);
  assert.notEqual(result.skipped, true);
  const after = await readHealth(id);
  assert.equal(after.isActive, true);
  assert.equal(after.testStatus, "active");
});

test("an invalid probe marks the connection errored with a cooldown and leaves isActive alone", async () => {
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ error: { message: "Incorrect API key provided" } }), {
      status: 401,
      headers: { "content-type": "application/json" },
    })) as typeof fetch;

  for (const isActive of [false, true]) {
    const { id, onboardingToken } = await createInitial(
      "openai",
      `openai invalid ${isActive}`,
      "sk-invalid-probe"
    );
    await providersDb.updateProviderConnection(id, { isActive });

    const result = (await testSingleConnection(id, undefined, {
      isInitialConnection: true,
      onboardingToken,
    })) as SkipResult;

    assert.equal(result.valid, false);
    assert.notEqual(result.skipped, true);
    const after = await readHealth(id);
    assert.equal(after.isActive, isActive, "a failed probe leaves isActive untouched");
    assert.equal(after.testStatus, "error");
    assert.ok(after.rateLimitedUntil, "a failed probe gets the short retry cooldown");
  }
});

test("an invalid initial probe consumes the token so no later skip can activate the row", async () => {
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ error: { message: "Incorrect API key provided" } }), {
      status: 401,
      headers: { "content-type": "application/json" },
    })) as typeof fetch;
  const { id, onboardingToken } = await createInitial(
    "openai",
    "openai invalid initial",
    "sk-invalid-initial"
  );

  const result = (await testSingleConnection(id, undefined, {
    isInitialConnection: true,
    onboardingToken,
  })) as SkipResult;
  assert.equal(result.valid, false);
  assert.equal(await readToken(id), undefined);

  const snapshot = await readRow(id);
  assert.equal(
    await providersDb.activateInitialConnectionIfUnchanged(id, {
      onboardingToken,
      updatedAt: snapshot.updatedAt as string,
    }),
    false
  );
  assert.equal((await readHealth(id)).isActive, false);
});

test("auggie: a real local CLI failure still marks the connection errored with a cooldown", async () => {
  const id = await createInactive("auggie", "auggie local");

  const result = (await testSingleConnection(id, undefined, { allowLocalSpawn: true })) as {
    valid: boolean;
    skipped?: boolean;
  };

  assert.equal(fs.existsSync(MARKER), true, "the local probe runs");
  assert.equal(result.valid, false);
  assert.notEqual(result.skipped, true);

  const after = await readHealth(id);
  assert.equal(after.testStatus, "error");
  assert.ok(after.rateLimitedUntil, "a real failure gets the short retry cooldown");
});

test("qoder: a local caller still runs the CLI runtime check and PAT probe", async () => {
  const id = await createInactive("qoder", "qoder local", "pt-test-personal-access-token");

  const result = (await testSingleConnection(id, undefined, { allowLocalSpawn: true })) as {
    skipped?: boolean;
  };

  assert.equal(fs.existsSync(MARKER), true, "the local CLI runs for a local caller");
  assert.notEqual(result.skipped, true);
});
