import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-claude-org-26-"));
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.API_KEY_SECRET = process.env.API_KEY_SECRET || "claude-org-26-test-secret";

const core = await import("../../src/lib/db/core.ts");
const providersDb = await import("../../src/lib/db/providers.ts");
const connectionPersistence = await import("../../src/lib/oauth/connectionPersistence.ts");
const { findExistingOAuthConnectionMatch, persistOAuthConnection } = connectionPersistence;

async function resetStorage(): Promise<void> {
  core.resetDbInstance();
  for (let attempt = 0; attempt < 10; attempt++) {
    try {
      if (fs.existsSync(TEST_DATA_DIR)) {
        fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      }
      break;
    } catch (error: unknown) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if ((code === "EBUSY" || code === "EPERM") && attempt < 9) {
        await new Promise((resolve) => setTimeout(resolve, 50 * (attempt + 1)));
      } else {
        throw error;
      }
    }
  }
  fs.mkdirSync(TEST_DATA_DIR, { recursive: true });
}

test.beforeEach(async () => {
  await resetStorage();
});

test.after(() => {
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test("findExistingOAuthConnectionMatch: Claude same email + different organizationUUID returns undefined", () => {
  const existing: Array<Record<string, unknown>> = [
    {
      id: "conn-claude-org-1",
      provider: "claude",
      authType: "oauth",
      email: "shared@example.com",
      providerSpecificData: {
        organizationUUID: "org-1",
        accountUUID: "acct-1",
      },
    },
  ];

  const match = findExistingOAuthConnectionMatch(existing, "claude", {
    email: "shared@example.com",
    providerSpecificData: {
      organizationUUID: "org-2",
      accountUUID: "acct-1",
    },
  });

  assert.equal(match, undefined);
});

test("findExistingOAuthConnectionMatch: Claude same email + matching organizationUUID and accountUUID returns match (trimmed parity)", () => {
  const existing: Array<Record<string, unknown>> = [
    {
      id: "conn-claude-org-1",
      provider: "claude",
      authType: "oauth",
      email: "shared@example.com",
      providerSpecificData: {
        organizationUUID: "org-1",
        accountUUID: "acct-1",
      },
    },
  ];

  const match = findExistingOAuthConnectionMatch(existing, "claude", {
    email: "shared@example.com",
    providerSpecificData: {
      organizationUUID: " org-1 ",
      accountUUID: " acct-1 ",
    },
  });

  assert.equal(match?.id, "conn-claude-org-1");
});

test("findExistingOAuthConnectionMatch: Claude same email + partial or differing accountUUID does not false-match", () => {
  const existingFull: Array<Record<string, unknown>> = [
    {
      id: "conn-claude-full",
      provider: "claude",
      authType: "oauth",
      email: "shared@example.com",
      providerSpecificData: {
        organizationUUID: "org-1",
        accountUUID: "acct-1",
      },
    },
  ];

  const diffAccount = findExistingOAuthConnectionMatch(existingFull, "claude", {
    email: "shared@example.com",
    providerSpecificData: {
      organizationUUID: "org-1",
      accountUUID: "acct-2",
    },
  });
  assert.equal(diffAccount, undefined, "same org but different accountUUID must not match");

  const missingIncomingAccount = findExistingOAuthConnectionMatch(existingFull, "claude", {
    email: "shared@example.com",
    providerSpecificData: {
      organizationUUID: "org-1",
    },
  });
  assert.equal(
    missingIncomingAccount,
    undefined,
    "existing org+account vs incoming org-only must not match"
  );

  const existingOrgOnly: Array<Record<string, unknown>> = [
    {
      id: "conn-claude-org-only",
      provider: "claude",
      authType: "oauth",
      email: "shared@example.com",
      providerSpecificData: {
        organizationUUID: "org-1",
      },
    },
  ];
  const missingIncomingBoth = findExistingOAuthConnectionMatch(existingOrgOnly, "claude", {
    email: "shared@example.com",
    providerSpecificData: {},
  });
  assert.equal(
    missingIncomingBoth,
    undefined,
    "existing organizationUUID vs incoming missing UUIDs must not match"
  );
});

test("findExistingOAuthConnectionMatch: Claude same email + neither side carries UUIDs preserves legacy email match", () => {
  const existingEmpty: Array<Record<string, unknown>> = [
    {
      id: "conn-claude-legacy-empty",
      provider: "claude",
      authType: "oauth",
      email: "legacy@example.com",
      providerSpecificData: {},
    },
  ];
  const emptyMatch = findExistingOAuthConnectionMatch(existingEmpty, "claude", {
    email: "legacy@example.com",
    providerSpecificData: {},
  });
  assert.equal(emptyMatch?.id, "conn-claude-legacy-empty");

  const existingCliUser: Array<Record<string, unknown>> = [
    {
      id: "conn-claude-legacy-cli",
      provider: "claude",
      authType: "oauth",
      email: "legacy-cli@example.com",
      providerSpecificData: { cliUserID: "abc" },
    },
  ];
  const whitespaceMatch = findExistingOAuthConnectionMatch(existingCliUser, "claude", {
    email: "legacy-cli@example.com",
    providerSpecificData: { organizationUUID: "  ", accountUUID: "   " },
  });
  assert.equal(whitespaceMatch?.id, "conn-claude-legacy-cli");
});

test("createProviderConnection: Claude same email + different organizationUUID creates 2 distinct rows", async () => {
  const first = await providersDb.createProviderConnection({
    provider: "claude",
    authType: "oauth",
    email: "shared@example.com",
    accessToken: "claude-tok-org-a",
    refreshToken: "claude-ref-org-a",
    providerSpecificData: {
      organizationUUID: "org-a",
      accountUUID: "acct-shared",
    },
  });

  const second = await providersDb.createProviderConnection({
    provider: "claude",
    authType: "oauth",
    email: "shared@example.com",
    accessToken: "claude-tok-org-b",
    refreshToken: "claude-ref-org-b",
    providerSpecificData: {
      organizationUUID: "org-b",
      accountUUID: "acct-shared",
    },
  });

  const claudeRows = await providersDb.getProviderConnections({ provider: "claude" });
  assert.notEqual(second.id, first.id);
  assert.equal(claudeRows.length, 2);

  const rowFirst = claudeRows.find((row) => row.id === first.id);
  const rowSecond = claudeRows.find((row) => row.id === second.id);
  assert.equal(rowFirst?.accessToken, "claude-tok-org-a");
  assert.equal(rowSecond?.accessToken, "claude-tok-org-b");
});

test("createProviderConnection: Claude same email + same organizationUUID and accountUUID updates single row", async () => {
  const first = await providersDb.createProviderConnection({
    provider: "claude",
    authType: "oauth",
    email: "repeat@example.com",
    accessToken: "claude-tok-v1",
    refreshToken: "claude-ref-v1",
    providerSpecificData: {
      organizationUUID: "org-same",
      accountUUID: "acct-same",
    },
  });

  const second = await providersDb.createProviderConnection({
    provider: "claude",
    authType: "oauth",
    email: "repeat@example.com",
    accessToken: "claude-tok-v2",
    refreshToken: "claude-ref-v2",
    providerSpecificData: {
      organizationUUID: "org-same",
      accountUUID: "acct-same",
    },
  });

  const claudeRows = await providersDb.getProviderConnections({ provider: "claude" });
  assert.equal(second.id, first.id);
  assert.equal(claudeRows.length, 1);
  assert.equal(claudeRows[0]?.accessToken, "claude-tok-v2");
});

test("createProviderConnection: Claude partial UUID vs missing UUID creates separate rows while no-UUID legacy rows merge", async () => {
  const fullUuid = await providersDb.createProviderConnection({
    provider: "claude",
    authType: "oauth",
    email: "partial@example.com",
    accessToken: "partial-tok-1",
    refreshToken: "partial-ref-1",
    providerSpecificData: {
      organizationUUID: "org-1",
      accountUUID: "acct-1",
    },
  });

  const orgOnly = await providersDb.createProviderConnection({
    provider: "claude",
    authType: "oauth",
    email: "partial@example.com",
    accessToken: "partial-tok-2",
    refreshToken: "partial-ref-2",
    providerSpecificData: {
      organizationUUID: "org-1",
    },
  });

  assert.notEqual(orgOnly.id, fullUuid.id);
  const partialRows = (await providersDb.getProviderConnections({ provider: "claude" })).filter(
    (row) => row.email === "partial@example.com"
  );
  assert.equal(partialRows.length, 2);

  const legacyFirst = await providersDb.createProviderConnection({
    provider: "claude",
    authType: "oauth",
    email: "legacy@example.com",
    accessToken: "legacy-tok-1",
    refreshToken: "legacy-ref-1",
    providerSpecificData: {},
  });

  const legacySecond = await providersDb.createProviderConnection({
    provider: "claude",
    authType: "oauth",
    email: "legacy@example.com",
    accessToken: "legacy-tok-2",
    refreshToken: "legacy-ref-2",
    providerSpecificData: {},
  });

  assert.equal(legacySecond.id, legacyFirst.id);
  const legacyRows = (await providersDb.getProviderConnections({ provider: "claude" })).filter(
    (row) => row.email === "legacy@example.com"
  );
  assert.equal(legacyRows.length, 1);
  assert.equal(legacyRows[0]?.accessToken, "legacy-tok-2");
});

test("persistOAuthConnection: unbound Claude remote link creates separate rows across orgs and updates matching org", async () => {
  const org1 = await persistOAuthConnection(
    "claude",
    {
      email: "multi-org@example.com",
      accessToken: "tok-org-1",
      refreshToken: "ref-org-1",
      expiresIn: 3600,
      providerSpecificData: {
        organizationUUID: "org-1",
        accountUUID: "acct-1",
      },
    },
    undefined
  );

  const org2 = await persistOAuthConnection(
    "claude",
    {
      email: "multi-org@example.com",
      accessToken: "tok-org-2",
      refreshToken: "ref-org-2",
      expiresIn: 3600,
      providerSpecificData: {
        organizationUUID: "org-2",
        accountUUID: "acct-1",
      },
    },
    undefined
  );

  const org1Refreshed = await persistOAuthConnection(
    "claude",
    {
      email: "multi-org@example.com",
      accessToken: "tok-org-1-refreshed",
      refreshToken: "ref-org-1-refreshed",
      expiresIn: 3600,
      providerSpecificData: {
        organizationUUID: "org-1",
        accountUUID: "acct-1",
      },
    },
    undefined
  );

  assert.notEqual(org2.id, org1.id);
  assert.equal(org1Refreshed.id, org1.id);

  const rows = await providersDb.getProviderConnections({ provider: "claude" });
  assert.equal(rows.length, 2);

  const rowOrg1 = rows.find((row) => row.id === org1.id);
  const rowOrg2 = rows.find((row) => row.id === org2.id);
  assert.equal(rowOrg1?.accessToken, "tok-org-1-refreshed");
  assert.equal(rowOrg2?.accessToken, "tok-org-2");
});

test("regression guard: Codex chatgptUserId and Kiro profileArn disambiguation stay intact", async () => {
  const codexA = await persistOAuthConnection("codex", {
    email: "codex-shared@example.com",
    accessToken: "codex-tok-a",
    refreshToken: "codex-ref-a",
    expiresIn: 3600,
    providerSpecificData: { chatgptUserId: "user-a" },
  });

  const codexB = await persistOAuthConnection("codex", {
    email: "codex-shared@example.com",
    accessToken: "codex-tok-b",
    refreshToken: "codex-ref-b",
    expiresIn: 3600,
    providerSpecificData: { chatgptUserId: "user-b" },
  });

  const codexRows = await providersDb.getProviderConnections({ provider: "codex" });
  assert.notEqual(codexB.id, codexA.id);
  assert.equal(codexRows.length, 2);

  const kiroA = await providersDb.createProviderConnection({
    provider: "kiro",
    authType: "oauth",
    email: "kiro-shared@example.com",
    accessToken: "kiro-tok-a",
    refreshToken: "kiro-ref-a",
    providerSpecificData: {
      authMethod: "imported",
      provider: "Google",
      profileArn: "arn:aws:codewhisperer:us-east-1:111111111111:profile/AAAA",
    },
  });

  const kiroB = await providersDb.createProviderConnection({
    provider: "kiro",
    authType: "oauth",
    email: "kiro-shared@example.com",
    accessToken: "kiro-tok-b",
    refreshToken: "kiro-ref-b",
    providerSpecificData: {
      authMethod: "imported",
      provider: "Google",
      profileArn: "arn:aws:codewhisperer:us-east-1:222222222222:profile/BBBB",
    },
  });

  const kiroRows = await providersDb.getProviderConnections({ provider: "kiro" });
  assert.notEqual(kiroB.id, kiroA.id);
  assert.equal(kiroRows.length, 2);
});
