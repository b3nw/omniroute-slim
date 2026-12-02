/**
 * #68 (GitHub #57): Claude OAuth usage 429/403 handling and stale quota snapshots.
 *
 * - `retry-after` on a 429 sets the cooldown (clamped), a 403 backs off for 10 minutes.
 * - While cooling down `getClaudeUsage` makes zero outbound requests (bootstrap included).
 * - 429/403/401/other 4xx never fall through to the admin-only legacy endpoint; 5xx still does.
 * - `parseClaude` never fabricates an `error` 0%-left row from a message-only payload.
 * - A kept previous snapshot is persisted with `_stale`/`_staleSince` so reloads and
 *   refresh-all keep the badge, and a fresh success clears it.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-claude-usage-68-"));
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.API_KEY_SECRET = "test-claude-usage-68-secret";
process.env.PROVIDER_LIMITS_SYNC_SPACING_MS = "0";

const cooldownMod = await import("../../open-sse/services/claudeUsageCooldown.ts");
const { getClaudeUsage } = await import("../../open-sse/services/usage/claude.ts");
const { parseQuotaData } =
  await import("../../src/app/(dashboard)/dashboard/usage/components/ProviderLimits/quotaParsing.ts");
const core = await import("../../src/lib/db/core.ts");
const providersDb = await import("../../src/lib/db/providers.ts");
const limitsDb = await import("../../src/lib/db/providerLimits.ts");
const limitsCache = await import("../../src/lib/usage/providerLimitsCache.ts");
const providerLimits = await import("../../src/lib/usage/providerLimits.ts");

const {
  OAUTH_USAGE_429_COOLDOWN_MS,
  OAUTH_USAGE_403_COOLDOWN_MS,
  parseClaudeUsageRetryAfterMs,
  markClaudeOauthUsage429,
  markClaudeOauthUsage403,
  getClaudeOauthUsageCooldown,
  isClaudeOauthUsageCoolingDown,
  _resetClaudeOauthUsageCooldown,
} = cooldownMod;

type ClaudeUsageResult = { message: string; quotas?: unknown; bootstrap?: unknown };
const fetchUsage = async (token: string) => (await getClaudeUsage(token)) as ClaudeUsageResult;

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const originalFetch = globalThis.fetch;
const SETTINGS_URL = "https://api.anthropic.com/v1/settings";

function trackedResponse(status: number, headers: Record<string, string> = {}) {
  const state = { cancelled: false };
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("upstream error body"));
    },
    cancel() {
      state.cancelled = true;
    },
  });
  return { response: new Response(body, { status, headers }), state };
}

function claudeUsageOk(utilization = 25) {
  return new Response(
    JSON.stringify({
      five_hour: {
        utilization,
        resets_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
      },
    }),
    { status: 200, headers: { "content-type": "application/json" } }
  );
}

/** Mock fetch: oauth/usage answers via `oauth` (given the bearer token), bootstrap 404s. */
function mockFetch(oauth: (token: string) => Response | Promise<Response>) {
  const urls: string[] = [];
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    urls.push(url);
    const auth = new Headers(init?.headers).get("authorization") ?? "";
    if (url.includes("/api/oauth/usage")) return oauth(auth.replace(/^Bearer /, ""));
    if (url.includes("/api/claude_cli/bootstrap")) return new Response("{}", { status: 404 });
    if (url === SETTINGS_URL) return new Response("denied", { status: 403 });
    throw new Error(`unexpected fetch: ${url}`);
  }) as typeof fetch;
  return urls;
}

async function resetStorage() {
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  fs.mkdirSync(TEST_DATA_DIR, { recursive: true });
}

test.beforeEach(async () => {
  globalThis.fetch = originalFetch;
  _resetClaudeOauthUsageCooldown();
  await resetStorage();
});

test.after(async () => {
  globalThis.fetch = originalFetch;
  _resetClaudeOauthUsageCooldown();
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

// ─── retry-after parsing + cooldown bookkeeping ──────────────────────────────

test("parseClaudeUsageRetryAfterMs parses delta-seconds and clamps to [30s, 1h]", () => {
  assert.equal(parseClaudeUsageRetryAfterMs("120"), 120_000);
  assert.equal(parseClaudeUsageRetryAfterMs(" 90 "), 90_000);
  assert.equal(parseClaudeUsageRetryAfterMs("5"), 30_000, "short hints clamp up to 30s");
  assert.equal(parseClaudeUsageRetryAfterMs("86400"), 3_600_000, "long hints clamp to 1h");
});

test("parseClaudeUsageRetryAfterMs parses an HTTP-date relative to now", () => {
  const now = Date.parse("2026-12-02T10:00:00.000Z");
  assert.equal(parseClaudeUsageRetryAfterMs("Wed, 02 Dec 2026 10:05:00 GMT", now), 300_000);
  assert.equal(parseClaudeUsageRetryAfterMs("Wed, 02 Dec 2026 10:00:10 GMT", now), 30_000);
  assert.equal(parseClaudeUsageRetryAfterMs("Thu, 03 Dec 2026 10:00:00 GMT", now), 3_600_000);
});

test("parseClaudeUsageRetryAfterMs returns null for missing, invalid or non-future values", () => {
  const now = Date.parse("2026-12-02T10:00:00.000Z");
  for (const value of [null, undefined, "", "   ", "soon", "-5", "0", "1e3"]) {
    assert.equal(parseClaudeUsageRetryAfterMs(value as string | null | undefined, now), null);
  }
  assert.equal(parseClaudeUsageRetryAfterMs("Wed, 02 Dec 2026 09:59:00 GMT", now), null);
});

test("markClaudeOauthUsage429 honours a custom window and never shortens an active one", () => {
  const t0 = 10_000_000;
  markClaudeOauthUsage429("tok", t0, 600_000);
  // A later default-length 429 must not cut the 10-minute retry-after window short.
  markClaudeOauthUsage429("tok", t0 + 1_000);
  assert.equal(isClaudeOauthUsageCoolingDown("tok", t0 + 599_000), true);
  assert.equal(isClaudeOauthUsageCoolingDown("tok", t0 + 600_001), false);
  // A longer window does extend.
  markClaudeOauthUsage429("tok-b", t0, 60_000);
  markClaudeOauthUsage429("tok-b", t0 + 30_000, 120_000);
  assert.equal(getClaudeOauthUsageCooldown("tok-b", t0)?.until, t0 + 150_000);
});

test("markClaudeOauthUsage403 backs off 10 minutes with a forbidden reason", () => {
  const t0 = 20_000_000;
  assert.equal(OAUTH_USAGE_403_COOLDOWN_MS, 600_000);
  assert.equal(OAUTH_USAGE_429_COOLDOWN_MS, 180_000);
  markClaudeOauthUsage403("tok", t0);
  assert.deepEqual(getClaudeOauthUsageCooldown("tok", t0 + 1), {
    until: t0 + 600_000,
    reason: "forbidden",
  });
  // A shorter 429 inside the 403 window keeps the longer forbidden window.
  markClaudeOauthUsage429("tok", t0 + 1_000);
  assert.equal(getClaudeOauthUsageCooldown("tok", t0 + 2_000)?.reason, "forbidden");
  assert.equal(isClaudeOauthUsageCoolingDown("tok", t0 + 600_001), false);
  assert.equal(getClaudeOauthUsageCooldown("tok", t0 + 600_001), null, "expired entry is GC'd");
  markClaudeOauthUsage403(undefined, t0);
  assert.equal(getClaudeOauthUsageCooldown(undefined, t0 + 1), null);
});

// ─── getClaudeUsage outbound behaviour ───────────────────────────────────────

test("active cooldown makes zero outbound requests (no bootstrap, no legacy)", async () => {
  markClaudeOauthUsage429("tok-rl");
  markClaudeOauthUsage403("tok-forbidden");
  const urls = mockFetch(() => claudeUsageOk());

  const rateLimited = await fetchUsage("tok-rl");
  assert.equal(rateLimited.message, "Claude OAuth usage endpoint rate-limited (cooldown active).");
  assert.equal(rateLimited.bootstrap, null);
  assert.equal(rateLimited.quotas, undefined);

  const forbidden = await fetchUsage("tok-forbidden");
  assert.match(forbidden.message, /HTTP 403, cooldown active/);
  assert.equal(forbidden.quotas, undefined);

  assert.deepEqual(urls, [], "cooldown path must not touch the network");
});

test("429 honours retry-after, cancels the body and skips the legacy fallback", async () => {
  const tracked = trackedResponse(429, { "retry-after": "600" });
  const urls = mockFetch(() => tracked.response);
  const before = Date.now();

  const usage = await fetchUsage("tok-429");
  assert.equal(usage.message, "Claude OAuth usage endpoint rate-limited (HTTP 429).");
  assert.equal(usage.quotas, undefined);
  assert.equal(tracked.state.cancelled, true, "discarded 429 body must be cancelled");
  assert.equal(urls.includes(SETTINGS_URL), false, "429 must not call the legacy endpoint");

  const cooldown = getClaudeOauthUsageCooldown("tok-429");
  assert.equal(cooldown?.reason, "rate_limited");
  assert.ok(cooldown!.until >= before + 600_000, "retry-after (10m) sets the window");
  assert.ok(cooldown!.until <= Date.now() + 600_000);
});

test("429 without retry-after falls back to the 3-minute default", async () => {
  mockFetch(() => trackedResponse(429).response);
  const before = Date.now();
  await getClaudeUsage("tok-429-default");
  const until = getClaudeOauthUsageCooldown("tok-429-default")!.until;
  assert.ok(until >= before + OAUTH_USAGE_429_COOLDOWN_MS);
  assert.ok(until <= Date.now() + OAUTH_USAGE_429_COOLDOWN_MS);
});

test("a retry-after of 401 seconds does not produce an auth-looking message", async () => {
  mockFetch(() => trackedResponse(429, { "retry-after": "401" }).response);
  const usage = await fetchUsage("tok-429-401s");
  assert.doesNotMatch(usage.message, /401|unauthori[sz]ed|re-?authenticate/i);
});

test("403 records a forbidden cooldown and skips the legacy fallback", async () => {
  const tracked = trackedResponse(403);
  const urls = mockFetch(() => tracked.response);

  const usage = await fetchUsage("tok-403");
  assert.equal(usage.message, "Claude OAuth usage endpoint unavailable (HTTP 403).");
  assert.equal(tracked.state.cancelled, true);
  assert.equal(urls.includes(SETTINGS_URL), false);
  assert.equal(getClaudeOauthUsageCooldown("tok-403")?.reason, "forbidden");

  // Next poll is suppressed entirely.
  const before = urls.length;
  await getClaudeUsage("tok-403");
  assert.equal(urls.length, before);
});

test("401 surfaces a re-authenticate message without legacy fallback or cooldown", async () => {
  const tracked = trackedResponse(401);
  const urls = mockFetch(() => tracked.response);

  const usage = await fetchUsage("tok-401");
  assert.equal(usage.message, "Claude OAuth token unauthorized (401). Please re-authenticate.");
  // Matches providerLimits' isUsageAuthError markers, so the reactive forced re-mint runs.
  assert.match(usage.message, /unauthorized/);
  assert.match(usage.message, /re-authenticate/);
  assert.equal(tracked.state.cancelled, true);
  assert.equal(urls.includes(SETTINGS_URL), false);
  assert.equal(isClaudeOauthUsageCoolingDown("tok-401"), false, "401 must not park the token");
});

test("other 4xx responses also skip the legacy fallback", async () => {
  const urls = mockFetch(() => trackedResponse(404).response);
  const usage = await fetchUsage("tok-404");
  assert.equal(usage.message, "Claude OAuth usage endpoint returned HTTP 404.");
  assert.equal(urls.includes(SETTINGS_URL), false);
});

test("5xx still falls back to the legacy settings/org endpoint after cancelling the body", async () => {
  const tracked = trackedResponse(503);
  const urls = mockFetch(() => tracked.response);
  const usage = await fetchUsage("tok-503");
  assert.equal(tracked.state.cancelled, true);
  assert.equal(urls.includes(SETTINGS_URL), true, "5xx keeps the console API-key fallback");
  assert.match(usage.message, /admin permissions/i);
  assert.equal(isClaudeOauthUsageCoolingDown("tok-503"), false);
});

// ─── parseClaude (dashboard) ─────────────────────────────────────────────────

test("parseClaude never fabricates an error 0%-left row from a message-only payload", () => {
  const parsed = parseQuotaData("claude", {
    message: "Claude OAuth usage endpoint rate-limited (cooldown active).",
  });
  assert.deepEqual(parsed, []);
});

test("parseClaude keeps real quotas and extra usage even when a message is present", () => {
  const parsed = parseQuotaData("claude", {
    message: "informational",
    quotas: { "session (5h)": { used: 40, total: 100, remainingPercentage: 60 } },
    extraUsage: { is_enabled: true, monthly_limit: 1000, used_credits: 250 },
  });
  const names = parsed.map((q: { name: string }) => q.name);
  assert.ok(names.includes("session (5h)"));
  assert.ok(names.includes("extra_usage"));
  assert.equal(
    parsed.some((q: { name: string }) => q.name === "error"),
    false
  );
});

// ─── stale snapshot persistence ──────────────────────────────────────────────

test("markProviderLimitsCacheEntryStale keeps the original age and is idempotent", () => {
  const previous = limitsCache.toProviderLimitsCacheEntry(
    { quotas: { session: { used: 1, total: 100 } } },
    "manual",
    "2026-12-01T00:00:00.000Z"
  );
  assert.equal(previous._stale, undefined, "fresh entries carry no stale marker");
  const stale = limitsCache.markProviderLimitsCacheEntryStale(previous, "HTTP 429");
  assert.equal(stale._stale, true);
  assert.equal(stale._staleSince, "2026-12-01T00:00:00.000Z");
  assert.equal(stale._staleReason, "HTTP 429");
  assert.equal(stale.fetchedAt, previous.fetchedAt);
  assert.equal(limitsCache.markProviderLimitsCacheEntryStale(stale, "HTTP 429"), stale);
  const restale = limitsCache.markProviderLimitsCacheEntryStale(stale, "HTTP 403");
  assert.equal(restale._staleSince, "2026-12-01T00:00:00.000Z");
  assert.equal(restale._staleReason, "HTTP 403");
});

test("db round-trip preserves _stale/_staleSince and omits them on fresh entries", () => {
  limitsDb.setProviderLimitsCache("conn-stale", {
    quotas: { session: { used: 1, total: 100 } },
    plan: null,
    message: null,
    fetchedAt: "2026-12-01T00:00:00.000Z",
    _stale: true,
    _staleSince: "2026-12-01T00:00:00.000Z",
    _staleReason: "rate limited",
  });
  limitsDb.setProviderLimitsCache("conn-fresh", {
    quotas: { session: { used: 1, total: 100 } },
    plan: null,
    message: null,
    fetchedAt: "2026-12-02T00:00:00.000Z",
  });
  const stale = limitsDb.getProviderLimitsCache("conn-stale")!;
  assert.equal(stale._stale, true);
  assert.equal(stale._staleSince, "2026-12-01T00:00:00.000Z");
  assert.equal(stale._staleReason, "rate limited");
  const fresh = limitsDb.getAllProviderLimitsCache()["conn-fresh"];
  assert.equal("_stale" in fresh, false);
  assert.equal("_staleSince" in fresh, false);
});

async function createClaudeConnection(accessToken: string) {
  const connection = (await providersDb.createProviderConnection({
    provider: "claude",
    authType: "oauth",
    name: `Claude #68 ${accessToken}`,
    email: `${accessToken}@example.test`,
    accessToken,
    refreshToken: `${accessToken}-refresh`,
    expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
  })) as { id: string };
  return connection.id;
}

test("fetchAndPersistProviderLimits persists the stale marker on 429 and clears it on success", async () => {
  const connectionId = await createClaudeConnection("tok-persist");

  mockFetch(() => claudeUsageOk(25));
  const first = await providerLimits.fetchAndPersistProviderLimits(connectionId, "manual");
  assert.equal(first.cache._stale, undefined);
  const goodFetchedAt = first.cache.fetchedAt;

  const urls = mockFetch(() => trackedResponse(429, { "retry-after": "60" }).response);
  const stale = await providerLimits.fetchAndPersistProviderLimits(connectionId, "manual");
  assert.equal(stale.usage._stale, true);
  assert.equal(stale.usage._staleSince, goodFetchedAt);
  assert.ok(stale.usage.quotas, "previous quotas are served");
  assert.equal(urls.includes(SETTINGS_URL), false);

  // A page reload (GET /api/usage/provider-limits) reads the persisted marker.
  const persisted = (await providerLimits.getSanitizedCachedProviderLimitsMap())[connectionId];
  assert.equal(persisted._stale, true);
  assert.equal(persisted._staleSince, goodFetchedAt);
  assert.deepEqual(persisted.quotas, first.cache.quotas);

  // Cooldown poll: zero requests, still stale.
  const cooldownUrls = mockFetch(() => claudeUsageOk(10));
  const cooled = await providerLimits.fetchAndPersistProviderLimits(connectionId, "manual");
  assert.equal(cooled.usage._stale, true);
  assert.equal(
    cooldownUrls.filter((u) => u.includes("anthropic.com")).length,
    0,
    "cooldown must not reach Anthropic"
  );

  // Fresh success after the cooldown clears the marker.
  _resetClaudeOauthUsageCooldown();
  mockFetch(() => claudeUsageOk(10));
  const fresh = await providerLimits.fetchAndPersistProviderLimits(connectionId, "manual");
  assert.equal(fresh.usage._stale, undefined);
  const cleared = limitsDb.getProviderLimitsCache(connectionId)!;
  assert.equal(cleared._stale, undefined);
  assert.equal(cleared._staleSince, undefined);
});

test("syncAllProviderLimits (refresh-all) keeps the stale marker in returned and persisted caches", async () => {
  const connectionId = await createClaudeConnection("tok-sync");

  mockFetch(() => claudeUsageOk(30));
  const first = await providerLimits.syncAllProviderLimits({ source: "manual" });
  const goodFetchedAt = first.caches[connectionId].fetchedAt;
  assert.equal(first.caches[connectionId]._stale, undefined);

  mockFetch(() => trackedResponse(403).response);
  const second = await providerLimits.syncAllProviderLimits({ source: "manual" });
  assert.equal(second.caches[connectionId]._stale, true);
  assert.equal(second.caches[connectionId]._staleSince, goodFetchedAt);
  const persisted = (await providerLimits.getSanitizedCachedProviderLimitsMap())[connectionId];
  assert.equal(persisted._stale, true);
  assert.equal(persisted._staleSince, goodFetchedAt);
  assert.ok(persisted.quotas);

  _resetClaudeOauthUsageCooldown();
  mockFetch(() => claudeUsageOk(5));
  const third = await providerLimits.syncAllProviderLimits({ source: "manual" });
  assert.equal(third.caches[connectionId]._stale, undefined);
  assert.equal(limitsDb.getProviderLimitsCache(connectionId)!._stale, undefined);
});

// ─── overlapping polls never mark a newer snapshot stale ─────────────────────

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}
const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));
const rateLimited = () => trackedResponse(429, { "retry-after": "60" }).response;

/** Poll A's oauth call parks until released, then 429s; every later call answers 200 (70%). */
function mockHeldRateLimitThenOk() {
  const started = deferred();
  const release = deferred();
  let calls = 0;
  mockFetch(async () => {
    if (++calls > 1) return claudeUsageOk(70);
    started.resolve();
    await release.promise;
    return rateLimited();
  });
  return { started: started.promise, release: release.resolve };
}

function assertFreshSnapshot(connectionId: string, expected: { quotas: unknown }) {
  const row = limitsDb.getProviderLimitsCache(connectionId)!;
  assert.equal(row._stale, undefined, "persisted row must stay fresh");
  assert.deepEqual(row.quotas, expected.quotas);
}

test("fetchAndPersistProviderLimits: an older poll's late 429 keeps a newer success fresh", async () => {
  const connectionId = await createClaudeConnection("tok-race-persist");
  mockFetch(() => claudeUsageOk(25));
  await providerLimits.fetchAndPersistProviderLimits(connectionId, "manual");
  await tick();

  const held = mockHeldRateLimitThenOk();
  const pollA = providerLimits.fetchAndPersistProviderLimits(connectionId, "manual");
  await held.started;
  const pollB = await providerLimits.fetchAndPersistProviderLimits(connectionId, "manual");
  assert.equal(pollB.cache._stale, undefined);
  held.release();

  const a = await pollA;
  assert.equal(a.cache._stale, undefined);
  assert.equal(a.usage._stale, undefined);
  assert.deepEqual(a.usage.quotas, pollB.cache.quotas);
  assertFreshSnapshot(connectionId, pollB.cache);
});

test("syncAllProviderLimits: a held 429 never marks a concurrent manual success stale", async () => {
  const connectionId = await createClaudeConnection("tok-race-sync");
  mockFetch(() => claudeUsageOk(25));
  await providerLimits.syncAllProviderLimits({ source: "manual" });
  await tick();

  const held = mockHeldRateLimitThenOk();
  const sweep = providerLimits.syncAllProviderLimits({ source: "manual" });
  await held.started;
  const pollB = await providerLimits.fetchAndPersistProviderLimits(connectionId, "manual");
  held.release();

  const result = await sweep;
  assert.equal(result.caches[connectionId]._stale, undefined);
  assert.deepEqual(result.caches[connectionId].quotas, pollB.cache.quotas);
  assertFreshSnapshot(connectionId, pollB.cache);
});

test("syncAllProviderLimits re-checks before the batch write so a recorded stale entry loses", async () => {
  const ids = {
    "tok-race-a": await createClaudeConnection("tok-race-a"),
    "tok-race-b": await createClaudeConnection("tok-race-b"),
  };
  mockFetch(() => claudeUsageOk(25));
  await providerLimits.syncAllProviderLimits({ source: "manual" });
  await tick();

  // OAuth connections sync one at a time: the first one 429s and is recorded stale, the
  // second is held open while a manual refresh of the first one succeeds.
  const order: string[] = [];
  const secondStarted = deferred();
  const release = deferred();
  mockFetch(async (token) => {
    if (order.includes(token)) return claudeUsageOk(70);
    order.push(token);
    if (order.length === 1) return rateLimited();
    secondStarted.resolve();
    await release.promise;
    return claudeUsageOk(40);
  });
  const sweep = providerLimits.syncAllProviderLimits({ source: "manual" });
  await secondStarted.promise;
  const firstId = ids[order[0] as keyof typeof ids];
  _resetClaudeOauthUsageCooldown();
  const pollB = await providerLimits.fetchAndPersistProviderLimits(firstId, "manual");
  assert.equal(pollB.cache._stale, undefined);
  release.resolve();

  const result = await sweep;
  assert.equal(result.succeeded, 2);
  assert.equal(result.caches[firstId]._stale, undefined);
  assert.deepEqual(result.caches[firstId].quotas, pollB.cache.quotas);
  assertFreshSnapshot(firstId, pollB.cache);
});

// ─── UI mapping of the persisted marker ──────────────────────────────────────

test("applyCachedQuotaState maps the persisted stale marker onto the card state", () => {
  const source = fs.readFileSync(
    path.join(repoRoot, "src/app/(dashboard)/dashboard/usage/components/ProviderLimits/index.tsx"),
    "utf8"
  );
  const start = source.indexOf("const applyCachedQuotaState = useCallback(");
  const block = source.slice(start, source.indexOf("const fetchCachedProviderLimits", start));
  assert.ok(start >= 0 && block.length > 0, "applyCachedQuotaState block not found");
  assert.match(
    block,
    /stale:\s*cached\._stale\s*\?\s*\{\s*since:\s*cached\._staleSince,\s*reason:\s*cached\._staleReason\s*\}\s*:\s*null/
  );
});

test("ProviderQuotaWidget renders the stale indicator from the cached entry", () => {
  const source = fs.readFileSync(
    path.join(repoRoot, "src/app/(dashboard)/home/ProviderQuotaWidget.tsx"),
    "utf8"
  );
  const start = source.indexOf("function ConnectionQuotas(");
  const block = source.slice(start, source.indexOf("quotas.length === 0 ?", start));
  assert.match(block, /cache\?\._stale && \(/);
  assert.match(block, /t\("staleQuotaTooltip"\)/);
});
