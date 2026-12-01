import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-api-key-five-hour-"));
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.API_KEY_SECRET = process.env.API_KEY_SECRET || "five-hour-limit-test-secret";

const core = await import("../../src/lib/db/core.ts");
const { runMigrations } = await import("../../src/lib/db/migrationRunner.ts");
const { updatePricing } = await import("@/lib/db/settings");
const apiKeysDb = await import("../../src/lib/db/apiKeys.ts");
const usageHistory = await import("../../src/lib/usage/usageHistory.ts");
const usageLimits = await import("../../src/lib/usage/apiKeyUsageLimits.ts");
const { enforceApiKeyPolicy } = await import("../../src/shared/utils/apiKeyPolicy.ts");
const { createKeySchema, updateKeyPermissionsSchema } =
  await import("../../src/shared/validation/schemas/keys.ts");
const keysRoute = await import("../../src/app/api/keys/route.ts");
const keyByIdRoute = await import("../../src/app/api/keys/[id]/route.ts");
const usageLimitsRoute = await import("../../src/app/api/keys/[id]/usage-limits/route.ts");

const HOUR_MS = 60 * 60 * 1000;
const NOW = Date.parse("2026-06-19T20:00:00.000Z");

async function resetStorage() {
  core.resetDbInstance();
  apiKeysDb.resetApiKeyState();
  usageHistory.clearPendingRequests();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  fs.mkdirSync(TEST_DATA_DIR, { recursive: true });
}

test.beforeEach(async () => {
  await resetStorage();
});

test.after(() => {
  core.resetDbInstance();
  apiKeysDb.resetApiKeyState();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

async function priceOneDollarPerMillion() {
  await updatePricing({
    claude: {
      "claude-opus-4-8": { input: 1, cached: 1, output: 1, reasoning: 1, cache_creation: 1 },
    },
    openai: {
      "gpt-4o": { input: 1, cached: 1, output: 1, reasoning: 1, cache_creation: 1 },
    },
  });
}

async function makeFiveHourKey(limitUsd = 1) {
  const created = await apiKeysDb.createApiKey("Five Hour Key", "machine-five-hour-01");
  await apiKeysDb.updateApiKeyPermissions(created.id, {
    usageLimitEnabled: true,
    fiveHourUsageLimitUsd: limitUsd,
  });
  apiKeysDb.clearApiKeyCaches();
  const metadata = await apiKeysDb.getApiKeyMetadata(created.key);
  assert.ok(metadata);
  return { created, metadata: metadata! };
}

async function spend(
  apiKeyId: string,
  inputTokens: number,
  timestamp: string,
  provider = "claude",
  model = "claude-opus-4-8"
) {
  await usageHistory.saveRequestUsage({
    provider,
    model,
    apiKeyId,
    apiKeyName: "Five Hour Key",
    tokens: { input: inputTokens, output: 0 },
    success: true,
    timestamp,
  });
}

function statusAt(metadata: Record<string, unknown>, nowMs = NOW) {
  return usageLimits.getApiKeyUsageLimitStatus(
    { ...(metadata as { id: string }), allowedConnections: null },
    { now: () => nowMs }
  );
}

function chatRequest(key: string) {
  return new Request("http://localhost/v1/chat/completions", {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({ model: "openai/gpt-4o", messages: [] }),
  });
}

test("migration adds api_keys.five_hour_usage_limit_usd and re-running migrations is a no-op", () => {
  const db = core.getDbInstance();
  const columns = (db.prepare("PRAGMA table_info(api_keys)").all() as Array<{ name: string }>).map(
    (column) => column.name
  );
  assert.ok(columns.includes("five_hour_usage_limit_usd"));
  const applied = db
    .prepare("SELECT name FROM _omniroute_migrations WHERE name = ?")
    .get("api_key_five_hour_limit") as { name: string } | undefined;
  assert.equal(applied?.name, "api_key_five_hour_limit");

  assert.equal(runMigrations(db), 0);
  const after = (db.prepare("PRAGMA table_info(api_keys)").all() as Array<{ name: string }>).map(
    (column) => column.name
  );
  assert.equal(after.filter((name) => name === "five_hour_usage_limit_usd").length, 1);
});

test("5-hour USD limit persists, defaults to null and clears with null", async () => {
  const created = await apiKeysDb.createApiKey("Five Hour Key", "machine-five-hour-02");
  let metadata = await apiKeysDb.getApiKeyMetadata(created.key);
  assert.equal(metadata?.fiveHourUsageLimitUsd, null);

  await apiKeysDb.updateApiKeyPermissions(created.id, { fiveHourUsageLimitUsd: 2.5 });
  apiKeysDb.clearApiKeyCaches();
  metadata = await apiKeysDb.getApiKeyMetadata(created.key);
  assert.equal(metadata?.fiveHourUsageLimitUsd, 2.5);
  assert.equal((await apiKeysDb.getApiKeyById(created.id))?.fiveHourUsageLimitUsd, 2.5);

  await apiKeysDb.updateApiKeyPermissions(created.id, { fiveHourUsageLimitUsd: null });
  apiKeysDb.clearApiKeyCaches();
  metadata = await apiKeysDb.getApiKeyMetadata(created.key);
  assert.equal(metadata?.fiveHourUsageLimitUsd, null);
});

test("spend inside the rolling 5h window trips the limit; reset is the oldest spend + 5h", async () => {
  await priceOneDollarPerMillion();
  const { created, metadata } = await makeFiveHourKey(1);
  const spentAt = new Date(NOW - 2 * HOUR_MS).toISOString();
  await spend(created.id, 1_200_000, spentAt);

  const status = await statusAt(metadata);

  assert.equal(status.fiveHourLimitUsd, 1);
  assert.equal(status.fiveHourSpentUsd, 1.2);
  assert.equal(status.fiveHourExceeded, true);
  assert.equal(status.fiveHourWindowStartIso, new Date(NOW - 5 * HOUR_MS).toISOString());
  assert.equal(
    status.fiveHourResetAtIso,
    new Date(Date.parse(spentAt) + 5 * HOUR_MS).toISOString()
  );
  // The daily/weekly windows are unconfigured, so they never block on their own.
  assert.equal(status.dailyExceeded, false);
  assert.equal(status.weeklyExceeded, false);
});

test("spend older than 5h ages out of the window", async () => {
  await priceOneDollarPerMillion();
  const { created, metadata } = await makeFiveHourKey(1);
  await spend(created.id, 3_000_000, new Date(NOW - 6 * HOUR_MS).toISOString());
  await spend(created.id, 400_000, new Date(NOW - 1 * HOUR_MS).toISOString());

  const status = await statusAt(metadata);

  assert.equal(status.fiveHourSpentUsd, 0.4);
  assert.equal(status.fiveHourExceeded, false);
  assert.equal(status.fiveHourResetAtIso, new Date(NOW + 4 * HOUR_MS).toISOString());
});

test("an empty 5h window resets 5h from now", async () => {
  const { metadata } = await makeFiveHourKey(1);
  const status = await statusAt(metadata);
  assert.equal(status.fiveHourSpentUsd, 0);
  assert.equal(status.fiveHourExceeded, false);
  assert.equal(status.fiveHourResetAtIso, new Date(NOW + 5 * HOUR_MS).toISOString());
});

test("a key without a 5h limit is never blocked by the 5h window", async () => {
  await priceOneDollarPerMillion();
  const created = await apiKeysDb.createApiKey("No Five Hour", "machine-five-hour-03");
  await apiKeysDb.updateApiKeyPermissions(created.id, { usageLimitEnabled: true });
  apiKeysDb.clearApiKeyCaches();
  const metadata = await apiKeysDb.getApiKeyMetadata(created.key);
  await spend(created.id, 50_000_000, new Date(NOW - HOUR_MS).toISOString());

  const status = await statusAt(metadata as Record<string, unknown>);
  assert.equal(status.fiveHourLimitUsd, null);
  assert.equal(status.fiveHourExceeded, false);
});

test("policy rejection fires on the 5h window alone for Anthropic and OpenAI clients", async () => {
  await priceOneDollarPerMillion();
  const { created, metadata } = await makeFiveHourKey(1);
  const spentAtMs = Date.now() - 2 * HOUR_MS;
  await spend(created.id, 1_500_000, new Date(spentAtMs).toISOString());

  const anthropic = await usageLimits.buildApiKeyUsageLimitPolicyRejection(
    new Request("http://localhost/v1/messages", {
      headers: { "anthropic-version": "2023-06-01" },
    }),
    { ...metadata, allowedConnections: null }
  );
  assert.ok(anthropic);
  assert.equal(anthropic.status, 400);
  const anthropicBody = (await anthropic.json()) as {
    type: string;
    error: { type: string; message: string };
  };
  assert.equal(anthropicBody.type, "error");
  assert.equal(anthropicBody.error.type, "invalid_request_error");
  assert.match(anthropicBody.error.message, /5-hour usage quota/);

  const openai = await usageLimits.buildApiKeyUsageLimitPolicyRejection(
    new Request("http://localhost/v1/chat/completions"),
    { ...metadata, allowedConnections: null }
  );
  assert.ok(openai);
  assert.equal(openai.status, 400);
  const openaiBody = (await openai.json()) as {
    error: { message: string };
  };
  assert.match(openaiBody.error.message, /5-hour usage quota/);
});

test("rejection message reports the 5h window with USD amounts for internal callers", async () => {
  const response = usageLimits.buildApiKeyUsageLimitRejection(
    new Request("http://localhost/v1/chat/completions"),
    {
      enabled: true,
      dailyLimitUsd: null,
      weeklyLimitUsd: null,
      dailySpentUsd: 1.25,
      weeklySpentUsd: 1.25,
      dailyWindowStartIso: "2026-06-19T03:00:00.000Z",
      dailyResetAtIso: "2026-06-20T03:00:00.000Z",
      weeklyWindowStartIso: "2026-06-12T20:00:00.000Z",
      weeklyResetAtIso: null,
      dailyExceeded: false,
      weeklyExceeded: false,
      fiveHourLimitUsd: 1,
      fiveHourSpentUsd: 1.25,
      fiveHourWindowStartIso: "2026-06-19T15:00:00.000Z",
      fiveHourResetAtIso: "2026-06-19T22:30:00.000Z",
      fiveHourExceeded: true,
    },
    NOW
  );
  assert.equal(response.status, 400);
  const body = (await response.json()) as { error: { message: string } };
  assert.equal(
    body.error.message,
    "This API key reached its 5-hour USD usage quota ($1.25 of $1.00, 125%). Resets in 2h 30m. Choose another allowed model after reset."
  );
});

test("three blocked windows name the other two and promise no single-window reset", async () => {
  const response = usageLimits.buildApiKeyUsageLimitRejection(
    new Request("http://localhost/v1/chat/completions"),
    {
      enabled: true,
      dailyLimitUsd: 1,
      weeklyLimitUsd: 1,
      dailySpentUsd: 2,
      weeklySpentUsd: 2,
      dailyWindowStartIso: "2026-06-19T03:00:00.000Z",
      dailyResetAtIso: "2026-06-20T03:00:00.000Z",
      weeklyWindowStartIso: "2026-06-12T20:00:00.000Z",
      weeklyResetAtIso: "2026-06-25T20:00:00.000Z",
      dailyExceeded: true,
      weeklyExceeded: true,
      fiveHourLimitUsd: 1,
      fiveHourSpentUsd: 2,
      fiveHourWindowStartIso: "2026-06-19T15:00:00.000Z",
      fiveHourResetAtIso: "2026-06-19T22:30:00.000Z",
      fiveHourExceeded: true,
    },
    NOW
  );
  const body = (await response.json()) as { error: { message: string } };
  assert.match(
    body.error.message,
    /The weekly and 5-hour windows also block this key; its daily reset alone will not restore access\./
  );
});

test("usage text builders add a 5-hour block only when a 5h limit is configured", () => {
  const base = {
    enabled: true,
    dailyLimitUsd: 10,
    weeklyLimitUsd: 50,
    dailySpentUsd: 2,
    weeklySpentUsd: 5.25,
    dailyWindowStartIso: "2026-06-19T03:00:00.000Z",
    dailyResetAtIso: "2026-06-20T03:00:00.000Z",
    weeklyWindowStartIso: "2026-06-12T20:00:00.000Z",
    weeklyResetAtIso: "2026-06-25T20:00:00.000Z",
    dailyExceeded: false,
    weeklyExceeded: false,
  };
  const withFiveHour = {
    ...base,
    fiveHourLimitUsd: 4,
    fiveHourSpentUsd: 1,
    fiveHourWindowStartIso: "2026-06-19T15:00:00.000Z",
    fiveHourResetAtIso: "2026-06-19T23:00:00.000Z",
    fiveHourExceeded: false,
  };

  assert.doesNotMatch(usageLimits.buildApiKeyUsageLimitText(base, NOW), /5-hour/);
  assert.doesNotMatch(usageLimits.buildApiKeyUsageLimitPercentText(base, NOW), /5-hour/);

  const text = usageLimits.buildApiKeyUsageLimitText(withFiveHour, NOW);
  assert.ok(
    text.startsWith(
      [
        "5-hour quota",
        "$4.00",
        "5-hour spent",
        "$1.00",
        "5-hour used",
        "25%",
        "Resets in 3h 0m",
        "",
        "Daily quota",
      ].join("\n")
    ),
    text
  );
  const percent = usageLimits.buildApiKeyUsageLimitPercentText(withFiveHour, NOW);
  assert.ok(
    percent.startsWith(["5-hour", "75% left", "⏱ reset in 3h 0m", "", "Daily"].join("\n")),
    percent
  );
});

test("the policy chokepoint enforces the 5h cap on a metadata object served from the cache", async () => {
  await priceOneDollarPerMillion();
  const { created } = await makeFiveHourKey(1);

  // First call fills the metadata cache while the key is still under its limit.
  const allowed = await enforceApiKeyPolicy(chatRequest(created.key), "openai/gpt-4o");
  assert.equal(allowed.rejection, null);
  const cached = await apiKeysDb.getApiKeyMetadata(created.key);
  assert.equal(cached?.fiveHourUsageLimitUsd, 1);

  await spend(created.id, 2_000_000, new Date().toISOString(), "openai", "gpt-4o");

  const blocked = await enforceApiKeyPolicy(chatRequest(created.key), "openai/gpt-4o");
  assert.ok(blocked.rejection);
  assert.equal(blocked.rejection?.status, 400);
  assert.match(JSON.stringify(await blocked.rejection!.json()), /5-hour usage quota/);
});

test("GET /api/keys/[id]/usage-limits echoes the 5h limit next to daily and weekly", async () => {
  const created = await apiKeysDb.createApiKey("Route Key", "machine-five-hour-route");
  await apiKeysDb.updateApiKeyPermissions(created.id, {
    usageLimitEnabled: true,
    dailyUsageLimitUsd: 4,
    fiveHourUsageLimitUsd: 2,
  });
  apiKeysDb.clearApiKeyCaches();

  const response = await usageLimitsRoute.GET(
    new Request("http://localhost/api/keys/x/usage-limits"),
    { params: Promise.resolve({ id: created.id }) }
  );

  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.key.fiveHourUsageLimitUsd, 2);
  assert.equal(body.key.dailyUsageLimitUsd, 4);
  assert.equal(body.status.fiveHourLimitUsd, 2);
});

test("key schemas validate fiveHourUsageLimitUsd on create and update", () => {
  const created = createKeySchema.safeParse({
    name: "Key",
    usageLimitEnabled: true,
    fiveHourUsageLimitUsd: "3.5",
  });
  assert.equal(created.success, true);
  assert.equal(created.data?.fiveHourUsageLimitUsd, 3.5);

  const updated = updateKeyPermissionsSchema.safeParse({ fiveHourUsageLimitUsd: 5 });
  assert.equal(updated.success, true);
  assert.equal(updated.data?.fiveHourUsageLimitUsd, 5);

  const cleared = updateKeyPermissionsSchema.safeParse({ fiveHourUsageLimitUsd: null });
  assert.equal(cleared.success, true);
  assert.equal(cleared.data?.fiveHourUsageLimitUsd, null);

  const rejected = updateKeyPermissionsSchema.safeParse({ fiveHourUsageLimitUsd: -1 });
  assert.equal(rejected.success, false);
});

test("multi-charge 5h window reports true quota recovery when oldest expiry keeps key blocked", async () => {
  await priceOneDollarPerMillion();
  const { created, metadata } = await makeFiveHourKey(1);
  // Same provider/model: $0.20 4h ago (expires in 1h) + $1.10 2h ago (expires in 3h).
  // Aging out $0.20 still leaves $1.10 >= $1.00, so access only recovers in 3h.
  await spend(created.id, 200_000, new Date(NOW - 4 * HOUR_MS).toISOString());
  await spend(created.id, 1_100_000, new Date(NOW - 2 * HOUR_MS).toISOString());

  const status = await statusAt(metadata);
  assert.equal(status.fiveHourSpentUsd, 1.3);
  assert.equal(status.fiveHourExceeded, true);
  assert.equal(status.fiveHourResetAtIso, new Date(NOW + 3 * HOUR_MS).toISOString());

  const rejection = usageLimits.buildApiKeyUsageLimitRejection(
    new Request("http://localhost/v1/chat/completions"),
    status,
    NOW
  );
  const body = (await rejection.json()) as { error: { message: string } };
  assert.match(body.error.message, /Resets in 3h 0m\./);
  assert.match(usageLimits.buildApiKeyUsageLimitText(status, NOW), /Resets in 3h 0m/);
  assert.match(usageLimits.buildApiKeyUsageLimitPercentText(status, NOW), /⏱ reset in 3h 0m/);
});

test("multi-charge 5h recovery walks individual chronological rows of the same model", async () => {
  await priceOneDollarPerMillion();
  const { created, metadata } = await makeFiveHourKey(1);
  // All same model/provider: $0.20 (-4h), $0.50 (-3h), $0.60 (-1h) -> total $1.30.
  // At +1h remaining is $1.10 (blocked); at +2h remaining is $0.60 < $1.00 (recovered).
  await spend(created.id, 200_000, new Date(NOW - 4 * HOUR_MS).toISOString());
  await spend(created.id, 500_000, new Date(NOW - 3 * HOUR_MS).toISOString());
  await spend(created.id, 600_000, new Date(NOW - 1 * HOUR_MS).toISOString());

  const status = await statusAt(metadata);
  assert.equal(status.fiveHourSpentUsd, 1.3);
  assert.equal(status.fiveHourExceeded, true);
  assert.equal(status.fiveHourResetAtIso, new Date(NOW + 2 * HOUR_MS).toISOString());
});

test("5h recovery requires remaining spend strictly below limit (exact equality stays blocked)", async () => {
  await priceOneDollarPerMillion();
  const { created, metadata } = await makeFiveHourKey(1);
  // $0.20 (-4h) + $1.00 (-2h) -> at +1h remaining is exact $1.00 (>= limit, still blocked).
  await spend(created.id, 200_000, new Date(NOW - 4 * HOUR_MS).toISOString());
  await spend(created.id, 1_000_000, new Date(NOW - 2 * HOUR_MS).toISOString());

  const status = await statusAt(metadata);
  assert.equal(status.fiveHourSpentUsd, 1.2);
  assert.equal(status.fiveHourExceeded, true);
  assert.equal(status.fiveHourResetAtIso, new Date(NOW + 3 * HOUR_MS).toISOString());
});

test("5h recovery uses oldest charge when aging it out drops remaining spend below limit", async () => {
  await priceOneDollarPerMillion();
  const { created, metadata } = await makeFiveHourKey(1);
  // $0.60 (-4h) + $0.60 (-2h) -> at +1h remaining is $0.60 < $1.00 (recovered).
  await spend(created.id, 600_000, new Date(NOW - 4 * HOUR_MS).toISOString());
  await spend(created.id, 600_000, new Date(NOW - 2 * HOUR_MS).toISOString());

  const status = await statusAt(metadata);
  assert.equal(status.fiveHourSpentUsd, 1.2);
  assert.equal(status.fiveHourExceeded, true);
  assert.equal(status.fiveHourResetAtIso, new Date(NOW + 1 * HOUR_MS).toISOString());
});

test("unpriced $0 requests do not skew 5h reset or recovery timestamps", async () => {
  await priceOneDollarPerMillion();
  const { created, metadata } = await makeFiveHourKey(1);
  // Unpriced model ($0) 4h ago + $0.40 priced 1h ago (under limit) -> reset is +4h.
  await spend(created.id, 500_000, new Date(NOW - 4 * HOUR_MS).toISOString(), "claude", "unpriced");
  await spend(created.id, 400_000, new Date(NOW - 1 * HOUR_MS).toISOString());

  const underLimit = await statusAt(metadata);
  assert.equal(underLimit.fiveHourSpentUsd, 0.4);
  assert.equal(underLimit.fiveHourExceeded, false);
  assert.equal(underLimit.fiveHourResetAtIso, new Date(NOW + 4 * HOUR_MS).toISOString());

  // Push over limit with $0.80 at -30m -> recovery is when the $0.40 row ages out at +4h.
  await spend(created.id, 800_000, new Date(NOW - 0.5 * HOUR_MS).toISOString());
  const overLimit = await statusAt(metadata);
  assert.equal(overLimit.fiveHourSpentUsd, 1.2);
  assert.equal(overLimit.fiveHourExceeded, true);
  assert.equal(overLimit.fiveHourResetAtIso, new Date(NOW + 4 * HOUR_MS).toISOString());
});

test("POST /api/keys and PATCH /api/keys/[id] normalize zero USD limits to null in responses and DB", async () => {
  const createZeroRes = await keysRoute.POST(
    new Request("http://localhost/api/keys", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Zero Limit Key",
        usageLimitEnabled: true,
        dailyUsageLimitUsd: 0,
        weeklyUsageLimitUsd: 0,
        fiveHourUsageLimitUsd: 0,
      }),
    })
  );
  assert.equal(createZeroRes.status, 201);
  const createdZero = await createZeroRes.json();
  assert.equal(createdZero.dailyUsageLimitUsd, null);
  assert.equal(createdZero.weeklyUsageLimitUsd, null);
  assert.equal(createdZero.fiveHourUsageLimitUsd, null);

  const fetchedAfterCreate = await (
    await keyByIdRoute.GET(new Request(`http://localhost/api/keys/${createdZero.id}`), {
      params: Promise.resolve({ id: createdZero.id }),
    })
  ).json();
  assert.equal(fetchedAfterCreate.dailyUsageLimitUsd, null);
  assert.equal(fetchedAfterCreate.weeklyUsageLimitUsd, null);
  assert.equal(fetchedAfterCreate.fiveHourUsageLimitUsd, null);

  // Set positive limits, then clear them via 0 on PATCH and verify response matches persisted null.
  const setPositiveRes = await keyByIdRoute.PATCH(
    new Request(`http://localhost/api/keys/${createdZero.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        dailyUsageLimitUsd: 10,
        weeklyUsageLimitUsd: 50,
        fiveHourUsageLimitUsd: 2.5,
      }),
    }),
    { params: Promise.resolve({ id: createdZero.id }) }
  );
  assert.equal(setPositiveRes.status, 200);
  const positiveBody = await setPositiveRes.json();
  assert.equal(positiveBody.dailyUsageLimitUsd, 10);
  assert.equal(positiveBody.weeklyUsageLimitUsd, 50);
  assert.equal(positiveBody.fiveHourUsageLimitUsd, 2.5);

  const clearWithZeroRes = await keyByIdRoute.PATCH(
    new Request(`http://localhost/api/keys/${createdZero.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        dailyUsageLimitUsd: 0,
        weeklyUsageLimitUsd: 0,
        fiveHourUsageLimitUsd: 0,
      }),
    }),
    { params: Promise.resolve({ id: createdZero.id }) }
  );
  assert.equal(clearWithZeroRes.status, 200);
  const clearedBody = await clearWithZeroRes.json();
  assert.equal(clearedBody.dailyUsageLimitUsd, null);
  assert.equal(clearedBody.weeklyUsageLimitUsd, null);
  assert.equal(clearedBody.fiveHourUsageLimitUsd, null);

  const usageLimitsAfterClear = await (
    await usageLimitsRoute.GET(
      new Request(`http://localhost/api/keys/${createdZero.id}/usage-limits`),
      { params: Promise.resolve({ id: createdZero.id }) }
    )
  ).json();
  assert.equal(usageLimitsAfterClear.key.dailyUsageLimitUsd, null);
  assert.equal(usageLimitsAfterClear.key.weeklyUsageLimitUsd, null);
  assert.equal(usageLimitsAfterClear.key.fiveHourUsageLimitUsd, null);
  assert.equal(usageLimitsAfterClear.status.fiveHourLimitUsd, null);
});

test("GET /v1/me/status adds no usage.limits shape for a key with a 5h limit", async () => {
  await priceOneDollarPerMillion();
  const created = await apiKeysDb.createApiKey("Status Key", "machine-five-hour-04", [
    "self:usage",
  ]);
  await apiKeysDb.updateApiKeyPermissions(created.id, {
    usageLimitEnabled: true,
    fiveHourUsageLimitUsd: 2,
    weeklyUsageLimitUsd: 40,
  });
  apiKeysDb.clearApiKeyCaches();
  await spend(created.id, 500_000, new Date(Date.now() - HOUR_MS).toISOString());

  const route = await import("../../src/app/api/v1/me/status/route.ts");
  const response = await route.GET(
    new Request("http://localhost/api/v1/me/status", {
      headers: { Authorization: `Bearer ${created.key}` },
    })
  );
  assert.equal(response.status, 200);
  const body = (await response.json()) as { usage: Record<string, unknown> };
  assert.equal("limits" in body.usage, false);
  assert.equal(JSON.stringify(body).includes("fiveHour"), false);
});
