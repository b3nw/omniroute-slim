/**
 * #57 — `mistral-vibe` ("Mistral (Vibe)") client-emulating provider.
 *
 * Covers the Vibe CLI wire fingerprint at egress (User-Agent, x-affinity, body
 * `metadata`), the locally re-applied Mistral 422/400 protections, the version
 * resolution chain (Client Version Modes → MISTRAL_VIBE_CLI_VERSION → pin), the
 * PyPI/GitHub auto-version sources, and that `mistral` stays a separate, untouched
 * provider.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-mistral-vibe-"));
const ORIGINAL_DATA_DIR = process.env.DATA_DIR;
const ORIGINAL_VIBE_VERSION = process.env.MISTRAL_VIBE_CLI_VERSION;
process.env.DATA_DIR = TEST_DATA_DIR;
delete process.env.MISTRAL_VIBE_CLI_VERSION;

const { getExecutor } = await import("../../open-sse/executors/index.ts");
const { DefaultExecutor } = await import("../../open-sse/executors/default.ts");
const vibe = await import("../../open-sse/executors/mistralVibe.ts");
const vibeClient = await import("../../open-sse/config/mistralVibeClient.ts");
const { sanitizeReasoningEffortForProvider } =
  await import("../../open-sse/executors/base/reasoningEffort.ts");
const { REGISTRY } = await import("../../open-sse/config/providerRegistry.ts");
const providers = await import("../../src/shared/constants/providers.ts");
const registry = await import("../../src/lib/client-versions/registry.ts");
const upstream = await import("../../src/lib/client-versions/upstream.ts");
const service = await import("../../src/lib/client-versions/service.ts");
const schemas = await import("../../src/lib/client-versions/schemas.ts");
const { isMistralUsageConnection } = await import("../../src/shared/utils/mistralQuota.ts");
const { isInformationalCreditProvider } =
  await import("../../src/shared/utils/informationalQuotaSources.ts");
const { classifyAmbiguousOrAuthError } =
  await import("../../src/app/api/providers/[id]/test/mistralAmbiguousAuth.ts");
const { isSupportedUsageConnection } = await import("../../src/lib/usage/providerLimits.ts");
const { isQuotaDashboardConnection } =
  await import("../../src/shared/utils/providerQuotaVisibility.ts");
const usageRoute = await import("../../src/app/api/usage/[connectionId]/route.ts");
const mistralUsage = await import("../../open-sse/services/usage/mistral.ts");
const providersDb = await import("../../src/lib/db/providers.ts");
const core = await import("../../src/lib/db/core.ts");
const quotaCache = await import("../../src/domain/quotaCache.ts");
const { translateRequest } = await import("../../open-sse/translator/index.ts");
const { FORMATS } = await import("../../open-sse/translator/formats.ts");
const { prepareUpstreamBody } = await import("../../open-sse/handlers/chatCore/upstreamBody.ts");
const { stripTrailingAssistantForProvider } =
  await import("../../open-sse/services/contextManager.ts");
const { validateProviderApiKey } = await import("../../src/lib/providers/validation.ts");
const { testSingleConnection } = await import("../../src/app/api/providers/[id]/test/route.ts");

const PIN = vibeClient.MISTRAL_VIBE_CLI_VERSION_PIN;
const PIN_UA = `mistral-client-python/Mistral-Vibe/${PIN}`;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

type Captured = { url: string; headers: Headers; body: Record<string, unknown> };
type ExecuteInput = Parameters<InstanceType<typeof DefaultExecutor>["execute"]>[0];

/** Run one non-streaming execute() and capture the upstream request. */
async function captureEgress(
  executor: { execute: (input: ExecuteInput) => Promise<unknown> },
  input: ExecuteInput
) {
  const originalFetch = globalThis.fetch;
  let captured: Captured | null = null;
  globalThis.fetch = async (url, init = {}) => {
    captured = {
      url: String(url),
      headers: new Headers(init.headers),
      body: JSON.parse(String(init.body || "{}")),
    };
    return new Response(JSON.stringify({ choices: [] }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };
  try {
    await executor.execute(input);
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.ok(captured, "expected one upstream fetch");
  return captured as Captured;
}

/** A downstream OpenCode/OpenAI-SDK client: forwarded UA + x-opencode-* + stainless headers. */
const THIRD_PARTY_CLIENT_HEADERS = {
  "user-agent": "OpenAI/JS 4.104.0 node",
  "x-opencode-session": "ses_downstream",
  "x-opencode-request": "req_downstream",
  "x-session-affinity": "aff_downstream",
  "x-title": "third-party-harness",
  "x-stainless-os": "Linux",
};

function chatBody(extra: Record<string, unknown> = {}) {
  return {
    model: "mistral-medium-3-5",
    messages: [
      { role: "user", content: "first" },
      { role: "assistant", content: "thought", reasoning_content: "replayed thinking" },
      { role: "user", content: "second" },
      { role: "assistant", content: "trailing prefill" },
    ],
    ...extra,
  };
}

test.beforeEach(() => {
  delete process.env.MISTRAL_VIBE_CLI_VERSION;
  registry.resetClientVersionRegistry();
  upstream.clearClientVersionEtagCache();
});

test.after(() => {
  registry.resetClientVersionRegistry();
  quotaCache.stopBackgroundRefresh();
  quotaCache.__clearForTests();
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  if (ORIGINAL_DATA_DIR === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = ORIGINAL_DATA_DIR;
  if (ORIGINAL_VIBE_VERSION === undefined) delete process.env.MISTRAL_VIBE_CLI_VERSION;
  else process.env.MISTRAL_VIBE_CLI_VERSION = ORIGINAL_VIBE_VERSION;
});

// ── Registration ─────────────────────────────────────────────────────────────

test("mistral-vibe is a standalone apikey provider dispatched to MistralVibeExecutor", async () => {
  const entry = REGISTRY["mistral-vibe"];
  assert.equal(entry.executor, "mistral-vibe");
  assert.equal(entry.authType, "apikey");
  assert.equal(entry.format, "openai");
  assert.equal(entry.baseUrl, REGISTRY.mistral.baseUrl);
  const ids = entry.models.map((m) => m.id);
  assert.ok(ids.includes("mistral-vibe-cli-latest"));
  assert.ok(ids.includes("mistral-medium-3-5"));

  assert.equal(providers.AI_PROVIDERS["mistral-vibe"].name, "Mistral (Vibe)");
  assert.equal(providers.AI_PROVIDERS.mistral.name, "Mistral (API)");

  const executor = await getExecutor("mistral-vibe");
  assert.ok(executor instanceof vibe.MistralVibeExecutor);
  assert.equal(executor.getProvider(), "mistral-vibe");
});

test("mistral stays separate: plain DefaultExecutor and no connection-family alias", async () => {
  const mistral = await getExecutor("mistral");
  assert.ok(mistral instanceof DefaultExecutor);
  assert.equal(mistral instanceof vibe.MistralVibeExecutor, false);
  assert.equal(REGISTRY.mistral.executor, "default");

  const aliases = providers.PROVIDER_CONNECTION_FAMILY_ALIASES;
  assert.equal(Object.hasOwn(aliases, "mistral"), false);
  assert.equal(Object.hasOwn(aliases, "mistral-vibe"), false);
  for (const members of Object.values(aliases)) {
    assert.equal(members.includes("mistral-vibe"), false);
  }
  assert.deepEqual(providers.getProviderConnectionFamilyIds("mistral"), ["mistral"]);
  assert.deepEqual(providers.getProviderConnectionFamilyIds("mistral-vibe"), ["mistral-vibe"]);
});

// ── Egress fingerprint ───────────────────────────────────────────────────────

test("egress: Vibe UA + x-affinity win over OpenCode/stainless/custom/extra overrides", async () => {
  const executor = await getExecutor("mistral-vibe");
  const captured = await captureEgress(executor, {
    model: "mistral-medium-3-5",
    body: chatBody({ prompt_cache_key: "conversation-123" }),
    stream: false,
    credentials: {
      apiKey: "vibe-test-key",
      connectionId: "conn-vibe-1",
      providerSpecificData: { customUserAgent: "Custom-Agent/9.9" },
    },
    clientHeaders: THIRD_PARTY_CLIENT_HEADERS,
    upstreamExtraHeaders: {
      "User-Agent": "model-extra/1.0",
      "x-affinity": "spoof",
      "X-Extra": "1",
    },
  });

  assert.equal(captured.url, "https://api.mistral.ai/v1/chat/completions");
  assert.equal(captured.headers.get("authorization"), "Bearer vibe-test-key");
  assert.equal(captured.headers.get("user-agent"), PIN_UA);

  const affinity = captured.headers.get("x-affinity");
  assert.match(affinity ?? "", UUID_RE);
  assert.equal(
    affinity,
    vibe.deriveMistralVibeSessionId({}, { prompt_cache_key: "conversation-123" })
  );

  // Third-party client identity never reaches Mistral; unrelated extra headers still do.
  for (const name of [
    "x-opencode-session",
    "x-opencode-request",
    "x-session-affinity",
    "x-title",
  ]) {
    assert.equal(captured.headers.get(name), null, name);
  }
  assert.equal(captured.headers.get("x-stainless-os"), null);
  assert.equal(captured.headers.get("x-extra"), "1");
});

test("egress: body metadata carries the Vibe attribution block", async () => {
  const executor = await getExecutor("mistral-vibe");
  const captured = await captureEgress(executor, {
    model: "mistral-medium-3-5",
    body: chatBody({ metadata: { user_id: "u-1", call_source: "spoofed", count: 3 } }),
    stream: false,
    credentials: { apiKey: "vibe-test-key", connectionId: "conn-vibe-1" },
    clientHeaders: THIRD_PARTY_CLIENT_HEADERS,
  });

  const metadata = captured.body.metadata as Record<string, unknown>;
  assert.equal(metadata.call_source, "vibe_code");
  assert.equal(metadata.host_kind, "local");
  assert.equal(metadata.call_type, "main_call");
  assert.equal(metadata.agent_entrypoint, "cli");
  assert.equal(metadata.client_name, "vibe_rs");
  assert.equal(metadata.version, PIN);
  assert.equal(metadata.agent_version, PIN);
  assert.match(String(metadata.message_id), UUID_RE);
  // No body session key → downstream x-opencode-session header wins over connectionId, shared with x-affinity.
  assert.equal(metadata.session_id, captured.headers.get("x-affinity"));
  assert.equal(
    metadata.session_id,
    vibe.deriveMistralVibeSessionId(
      { connectionId: "conn-vibe-1" },
      {},
      { "x-opencode-session": "ses_downstream" }
    )
  );
  // Client string metadata survives; non-string values are dropped (upstream stringifies all).
  assert.equal(metadata.user_id, "u-1");
  assert.equal(Object.hasOwn(metadata, "count"), false);
  for (const value of Object.values(metadata)) assert.equal(typeof value, "string");
});

test("egress: Mistral 422/400 protections are re-applied for mistral-vibe", async () => {
  const executor = await getExecutor("mistral-vibe");
  const captured = await captureEgress(executor, {
    model: "mistral-medium-3-5",
    body: chatBody({ client_metadata: { originator: "codex" } }),
    stream: false,
    credentials: { apiKey: "vibe-test-key" },
  });

  assert.equal(Object.hasOwn(captured.body, "client_metadata"), false);
  const messages = captured.body.messages as Array<Record<string, unknown>>;
  assert.equal(messages.at(-1)?.role, "user", "trailing assistant turn stripped");
  assert.equal(messages.length, 3);
  assert.ok(messages.every((m) => !Object.hasOwn(m, "reasoning_content")));
});

test("devstral: reasoning_effort is stripped by the executor and the sanitizer", () => {
  const executor = new vibe.MistralVibeExecutor();
  const body = {
    model: "devstral-medium-latest",
    messages: [{ role: "user", content: "hi" }],
    reasoning_effort: "high",
  };
  const out = executor.transformRequest("devstral-medium-latest", body, false, {}) as Record<
    string,
    unknown
  >;
  assert.equal(Object.hasOwn(out, "reasoning_effort"), false);

  const sanitized = sanitizeReasoningEffortForProvider(
    { ...body },
    "mistral-vibe",
    "devstral-medium-latest"
  ) as Record<string, unknown>;
  assert.equal(Object.hasOwn(sanitized, "reasoning_effort"), false);

  const kept = executor.transformRequest(
    "mistral-medium-3-5",
    { ...body, model: "mistral-medium-3-5" },
    false,
    {}
  ) as Record<string, unknown>;
  assert.equal(kept.reasoning_effort, "high");
});

test("mistral egress keeps its pre-#57 shape: no Vibe UA, x-affinity or metadata", async () => {
  const executor = await getExecutor("mistral");
  const captured = await captureEgress(executor, {
    model: "mistral-medium-3-5",
    body: chatBody({ prompt_cache_key: "conversation-123" }),
    stream: false,
    credentials: { apiKey: "studio-key", connectionId: "conn-api-1" },
    clientHeaders: { "user-agent": "opencode/1.2.3", "x-opencode-session": "ses_1" },
  });

  assert.equal(captured.headers.get("user-agent"), "opencode/1.2.3");
  assert.equal(captured.headers.get("x-affinity"), null);
  assert.equal(captured.headers.get("x-opencode-session"), "ses_1");
  assert.equal(Object.hasOwn(captured.body, "metadata"), false);
});

// ── Session identity ─────────────────────────────────────────────────────────

test("x-affinity derivation: stable per session, priority order, UUIDs pass through", () => {
  const derive = vibe.deriveMistralVibeSessionId;
  const creds = { connectionId: "conn-a" };
  const a1 = derive(creds, { prompt_cache_key: "k1", session_id: "s1" });
  assert.equal(a1, derive({}, { prompt_cache_key: "k1" }), "prompt_cache_key wins");
  assert.equal(a1, derive(creds, { prompt_cache_key: "k1" }), "stable across calls");
  assert.notEqual(a1, derive(creds, { prompt_cache_key: "k2" }));
  assert.equal(derive(creds, { session_id: "s1" }), derive({}, { session_id: "s1" }));
  assert.equal(derive(creds, { conversation_id: "c1" }), derive({}, { conversation_id: "c1" }));
  assert.equal(derive(creds, {}), derive(creds, { messages: [] }), "connectionId fallback");
  assert.notEqual(derive(creds, {}), derive({ connectionId: "conn-b" }, {}));
  for (const id of [a1, derive(creds, {})]) assert.match(id, UUID_RE);

  const uuid = "3F2504E0-4F89-11D3-9A0C-0305E82C3301";
  assert.equal(derive({}, { session_id: uuid }), uuid.toLowerCase());
  // No session source at all → a process-stable UUID.
  assert.equal(derive({}, {}), derive(null, null));
});

test("metadata builder keeps a known call_type and overrides attribution keys", () => {
  const meta = vibe.buildMistralVibeMetadata(
    { call_type: "secondary_call", host_kind: "remote", session_id: "x" },
    "11111111-2222-5333-8444-555555555555",
    "3.9.0"
  );
  assert.equal(meta.call_type, "secondary_call");
  assert.equal(meta.host_kind, "local");
  assert.equal(meta.session_id, "11111111-2222-5333-8444-555555555555");
  assert.equal(meta.version, "3.9.0");
  assert.equal(vibe.buildMistralVibeMetadata({ call_type: "bogus" }, "s").call_type, "main_call");
});

// ── Version resolution + auto updater ────────────────────────────────────────

test("version order: Client Version Modes → MISTRAL_VIBE_CLI_VERSION → pin", () => {
  assert.equal(vibeClient.getMistralVibeUserAgent(), PIN_UA);

  process.env.MISTRAL_VIBE_CLI_VERSION = "3.5.0";
  assert.equal(vibeClient.getMistralVibeClientVersion(), "3.5.0");
  process.env.MISTRAL_VIBE_CLI_VERSION = "3.5.0\r\nX-Evil: 1";
  assert.equal(vibeClient.getMistralVibeClientVersion(), PIN, "unsafe env value ignored");

  process.env.MISTRAL_VIBE_CLI_VERSION = "3.5.0";
  registry.setClientVersionModes({ "mistral-vibe": { mode: "manual", manualVersion: "4.0.1" } });
  assert.equal(vibeClient.getMistralVibeUserAgent(), "mistral-client-python/Mistral-Vibe/4.0.1");

  const headers = new vibe.MistralVibeExecutor().buildHeaders({ apiKey: "k" }, true, null, null);
  assert.equal(headers["User-Agent"], "mistral-client-python/Mistral-Vibe/4.0.1");
});

test("client-version product: defaults, schema, labels, env source and wire preview", () => {
  assert.ok(registry.CLIENT_VERSION_PRODUCTS.includes("mistral-vibe"));
  assert.deepEqual(registry.createDefaultClientVersionModes()["mistral-vibe"], { mode: "off" });
  assert.equal(service.CLIENT_VERSION_PRODUCT_LABELS["mistral-vibe"], "Mistral Vibe CLI");
  assert.equal(
    schemas.updateClientVersionModeSchema.safeParse({ product: "mistral-vibe", mode: "automatic" })
      .success,
    true
  );

  assert.deepEqual(service.getClientWirePreview("mistral-vibe"), { "User-Agent": PIN_UA });
  assert.equal(service.resolveActiveVersionSource("mistral-vibe", { mode: "off" }), "default");
  process.env.MISTRAL_VIBE_CLI_VERSION = "3.6.0";
  assert.equal(service.resolveActiveVersionSource("mistral-vibe", { mode: "off" }), "env");
  assert.deepEqual(service.getClientWirePreview("mistral-vibe"), {
    "User-Agent": "mistral-client-python/Mistral-Vibe/3.6.0",
  });
});

test("upstream: PyPI info.version parser", () => {
  assert.equal(upstream.parsePypiPackage({ info: { version: "3.2.0" } }), "3.2.0");
  assert.equal(upstream.parsePypiPackage({ info: { version: "v3.2.0" } }), "3.2.0");
  assert.equal(upstream.parsePypiPackage({ info: { version: "3.2.0 evil" } }), null);
  assert.equal(upstream.parsePypiPackage({ info: null }), null);
  assert.equal(upstream.parsePypiPackage("not json"), null);
});

test("upstream: PyPI first, GitHub releases fallback", async () => {
  const calls: string[] = [];
  let pypiStatus = 200;
  const fetchImpl = async (url: string) => {
    calls.push(url);
    if (url === "https://pypi.org/pypi/mistral-vibe/json") {
      return pypiStatus === 200
        ? new Response(JSON.stringify({ info: { version: "3.2.0" } }), { status: 200 })
        : new Response("unavailable", { status: pypiStatus });
    }
    if (url === "https://api.github.com/repos/mistralai/mistral-vibe/releases/latest") {
      return new Response(JSON.stringify({ tag_name: "v3.2.1" }), { status: 200 });
    }
    throw new Error(`unexpected url ${url}`);
  };

  assert.equal(await upstream.fetchLatestClientVersion("mistral-vibe", fetchImpl), "3.2.0");
  assert.deepEqual(calls, ["https://pypi.org/pypi/mistral-vibe/json"]);

  calls.length = 0;
  pypiStatus = 503;
  assert.equal(await upstream.fetchLatestClientVersion("mistral-vibe", fetchImpl), "3.2.1");
  assert.deepEqual(calls, [
    "https://pypi.org/pypi/mistral-vibe/json",
    "https://api.github.com/repos/mistralai/mistral-vibe/releases/latest",
  ]);
});

// ── Usage / test-route helpers ───────────────────────────────────────────────

test("isMistralUsageConnection recognizes mistral-vibe (and still mistral)", () => {
  assert.equal(isMistralUsageConnection({ provider: "mistral-vibe" }), true);
  assert.equal(isMistralUsageConnection({ provider: "Mistral-Vibe" }), true);
  assert.equal(isMistralUsageConnection({ provider: "mistral" }), true);
  assert.equal(isMistralUsageConnection({ provider: "mistral-vibe-x" }), false);
  assert.equal(isMistralUsageConnection({ provider: "codestral" }), false);
  assert.equal(isInformationalCreditProvider("mistral-vibe"), true);
});

test("Provider Limits: mistral-vibe apikey connections are usage-supported + dashboarded", () => {
  const connection = { id: "conn-vibe", provider: "mistral-vibe", authType: "apikey" };
  assert.ok(providers.USAGE_SUPPORTED_PROVIDERS.includes("mistral-vibe"));
  assert.equal(isSupportedUsageConnection(connection), true);
  assert.equal(isQuotaDashboardConnection(connection), true);
});

test("GET /api/usage/[connectionId] returns the billing budget for mistral-vibe", async () => {
  mistralUsage.resetMistralUsageCacheForTests();
  quotaCache.__clearForTests();
  const created = (await providersDb.createProviderConnection({
    provider: "mistral-vibe",
    authType: "apikey",
    name: "vibe-usage",
    apiKey: "vibe-usage-key",
    isActive: true,
  })) as { id: string };
  const pool = { usage_percentage: 10, initial_budget: 150, currency: "USD", payg_enabled: false };
  const calls: string[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    calls.push(url);
    const body =
      url === mistralUsage.MISTRAL_BUDGET_URL
        ? { vibe_budget: { ...pool, reset_at: "2026-12-01T00:00:00Z" } }
        : url === mistralUsage.MISTRAL_SUBSCRIPTION_URL
          ? { plan_name: "INDIVIDUAL", payg_enabled: false, enterprise: false }
          : null;
    return body
      ? new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } })
      : new Response(null, { status: 404 });
  }) as typeof fetch;
  try {
    const res = await usageRoute.GET(new Request("http://localhost/api/usage/x"), {
      params: Promise.resolve({ connectionId: created.id }),
    });
    assert.equal(res.status, 200);
    const usage = (await res.json()) as { plan?: string; quotas?: Record<string, unknown> };
    assert.equal(usage.plan, "Mistral Pro");
    assert.deepEqual(Object.keys(usage.quotas ?? {}), ["vibe_monthly"]);
    assert.deepEqual(calls.sort(), [
      mistralUsage.MISTRAL_BUDGET_URL,
      mistralUsage.MISTRAL_SUBSCRIPTION_URL,
    ]);
    // Informational only: never feeds the routing quota cache.
    assert.equal(quotaCache.getQuotaCache(created.id), null);
  } finally {
    globalThis.fetch = originalFetch;
    mistralUsage.resetMistralUsageCacheForTests();
  }
});

test("a bare Mistral 401 is ambiguous for mistral-vibe too", () => {
  const vibe401 = classifyAmbiguousOrAuthError("mistral-vibe", "unauthorized", "Unauthorized", 401);
  assert.equal(vibe401.type, "upstream_ambiguous_auth_or_quota");
  const other = classifyAmbiguousOrAuthError("openai", "unauthorized", "Unauthorized", 401);
  assert.equal(other.type, "upstream_auth_error");
});

// ── Round 2 remediation regressions (#57) ────────────────────────────────────

test("[P2-1] egress: distinct x-session-id / x-opencode-session headers isolate sessions on shared connectionId", async () => {
  const executor = await getExecutor("mistral-vibe");
  const sharedCreds = { apiKey: "vibe-test-key", connectionId: "conn-shared" };
  const callerBody = chatBody();
  const bodySnapshot = structuredClone(callerBody);

  const runA = await captureEgress(executor, {
    model: "mistral-medium-3-5",
    body: callerBody,
    stream: false,
    credentials: sharedCreds,
    clientHeaders: { "X-Session-Id": "conv-alpha", "x-opencode-session": "oc-fallback" },
  });
  const runB = await captureEgress(executor, {
    model: "mistral-medium-3-5",
    body: callerBody,
    stream: false,
    credentials: sharedCreds,
    clientHeaders: { "x-session-id": "conv-beta" },
  });
  const runOpencode = await captureEgress(executor, {
    model: "mistral-medium-3-5",
    body: callerBody,
    stream: false,
    credentials: sharedCreds,
    clientHeaders: { "X-Opencode-Session": "oc-session-1" },
  });
  const runConnFallback = await captureEgress(executor, {
    model: "mistral-medium-3-5",
    body: callerBody,
    stream: false,
    credentials: sharedCreds,
  });

  // Caller body is never mutated and no downstream session headers leak upstream.
  assert.deepEqual(callerBody, bodySnapshot);
  for (const run of [runA, runB, runOpencode, runConnFallback]) {
    const affinity = run.headers.get("x-affinity");
    const metaSession = (run.body.metadata as Record<string, unknown>).session_id;
    assert.match(affinity ?? "", UUID_RE);
    assert.equal(affinity, metaSession, "x-affinity and metadata.session_id must match");
    for (const h of [
      "x-session-id",
      "x-opencode-session",
      "x-opencode-session-id",
      "x-session-affinity",
      "x_session_id",
      "x-omniroute-session",
      "session-id",
    ]) {
      assert.equal(run.headers.get(h), null, `${h} must not leak upstream`);
    }
  }

  const ids = [
    runA.headers.get("x-affinity"),
    runB.headers.get("x-affinity"),
    runOpencode.headers.get("x-affinity"),
    runConnFallback.headers.get("x-affinity"),
  ];
  assert.equal(new Set(ids).size, 4, "each distinct session source produces a distinct UUID");
  assert.equal(ids[0], vibe.deriveMistralVibeSessionId({}, {}, { "x-session-id": "conv-alpha" }));
  assert.equal(
    ids[2],
    vibe.deriveMistralVibeSessionId({}, {}, { "x-opencode-session": "oc-session-1" })
  );
  assert.equal(ids[3], vibe.deriveMistralVibeSessionId(sharedCreds, {}));

  // Header priority across all 7 variants; body keys still outrank headers.
  assert.equal(
    vibe.readSessionHeader({
      "Session-Id": "bare",
      "X-Omniroute-Session": "omni",
      X_Session_Id: "under",
    }),
    "under"
  );
  assert.equal(
    vibe.deriveMistralVibeSessionId(
      sharedCreds,
      { conversation_id: "body-conv" },
      { "x-session-id": "hdr-conv" }
    ),
    vibe.deriveMistralVibeSessionId({}, { conversation_id: "body-conv" })
  );
});

test("[P2-1] concurrent execute() calls sharing one body object keep per-request header affinity isolated", async () => {
  const executor = await getExecutor("mistral-vibe");
  const sharedBody = chatBody();
  const sharedCreds = { apiKey: "vibe-test-key", connectionId: "conn-concurrent" };
  const seen: Array<{ affinity: string | null; metaSession: unknown }> = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: string | URL | Request, init: RequestInit = {}) => {
    await new Promise((resolve) => setTimeout(resolve, 10));
    const headers = new Headers(init.headers);
    const parsed = JSON.parse(String(init.body || "{}")) as { metadata?: { session_id?: unknown } };
    seen.push({ affinity: headers.get("x-affinity"), metaSession: parsed.metadata?.session_id });
    return new Response(JSON.stringify({ choices: [] }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;

  try {
    await Promise.all([
      executor.execute({
        model: "mistral-medium-3-5",
        body: sharedBody,
        stream: false,
        credentials: sharedCreds,
        clientHeaders: { "x-session-id": "concurrent-1" },
      }),
      executor.execute({
        model: "mistral-medium-3-5",
        body: sharedBody,
        stream: false,
        credentials: sharedCreds,
        clientHeaders: { "x-session-id": "concurrent-2" },
      }),
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }

  assert.equal(seen.length, 2);
  for (const item of seen) assert.equal(item.affinity, item.metaSession);
  assert.notEqual(seen[0].affinity, seen[1].affinity);
});

test("[P2-2] translateRequest -> prepareUpstreamBody -> execute preserves validated Vibe call_type without leaking other metadata", async () => {
  const executor = await getExecutor("mistral-vibe");
  const credentials = { apiKey: "vibe-test-key", connectionId: "conn-vibe-calltype" };

  for (const callType of ["title_generation", "secondary_call"] as const) {
    const incoming = {
      model: "mistral-medium-3-5",
      messages: [{ role: "user", content: "Summarize this conversation" }],
      metadata: { call_type: callType, user_id: "claude-secret-user", custom: "drop-me" },
    };
    const translated = translateRequest(
      FORMATS.OPENAI,
      FORMATS.OPENAI,
      "mistral-medium-3-5",
      incoming,
      false,
      credentials,
      "mistral-vibe"
    );
    const upstreamBody = await prepareUpstreamBody({
      translatedBody: translated as Record<string, unknown>,
      modelToCall: "mistral-medium-3-5",
      provider: "mistral-vibe",
      targetFormat: FORMATS.OPENAI,
      credentials,
    });
    const captured = await captureEgress(executor, {
      model: "mistral-medium-3-5",
      body: upstreamBody,
      stream: false,
      credentials,
    });
    const metadata = captured.body.metadata as Record<string, unknown>;
    assert.equal(metadata.call_type, callType);
    assert.equal(Object.hasOwn(metadata, "user_id"), false, "metadata.user_id must not leak");
    assert.equal(Object.hasOwn(metadata, "custom"), false, "arbitrary metadata must not leak");
  }

  // Unvalidated call_type + non-mistral-vibe providers never leak metadata.
  const bogusTranslated = translateRequest(
    FORMATS.OPENAI,
    FORMATS.OPENAI,
    "mistral-medium-3-5",
    {
      model: "mistral-medium-3-5",
      messages: [{ role: "user", content: "hi" }],
      metadata: { call_type: "evil_call_type", user_id: "u-9" },
    },
    false,
    credentials,
    "mistral-vibe"
  ) as Record<string, unknown>;
  assert.equal(Object.hasOwn(bogusTranslated, "metadata"), false);

  for (const otherProvider of ["mistral", "openai"]) {
    const otherTranslated = translateRequest(
      FORMATS.OPENAI,
      FORMATS.OPENAI,
      "mistral-medium-3-5",
      {
        model: "mistral-medium-3-5",
        messages: [{ role: "user", content: "hi" }],
        metadata: { call_type: "title_generation", user_id: "u-9" },
      },
      false,
      credentials,
      otherProvider
    ) as Record<string, unknown>;
    assert.equal(
      Object.hasOwn(otherTranslated, "metadata"),
      false,
      `${otherProvider} must not receive metadata`
    );
  }
});

test("[P2-3] validateProviderApiKey + testSingleConnection preserve bare Mistral 401 as ambiguous and explicit auth 401 as auth error", async () => {
  const created = (await providersDb.createProviderConnection({
    provider: "mistral-vibe",
    authType: "apikey",
    name: "vibe-probe-401",
    apiKey: "vibe-probe-key",
    isActive: true,
  })) as { id: string };

  const originalFetch = globalThis.fetch;
  try {
    // 1. Bare quota-ambiguous 401 on /v1/models
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ detail: "Unauthorized" }), {
        status: 401,
        headers: { "content-type": "application/json" },
      })) as typeof fetch;

    const bareValidation = (await validateProviderApiKey({
      provider: "mistral-vibe",
      apiKey: "vibe-probe-key",
    })) as { valid: boolean; statusCode?: number; error?: string };
    assert.equal(bareValidation.valid, false);
    assert.equal(bareValidation.statusCode, 401);
    assert.equal(bareValidation.error, "Unauthorized");

    const bareRoute = (await testSingleConnection(created.id)) as {
      valid: boolean;
      diagnosis?: { type?: string; code?: string };
    };
    assert.equal(bareRoute.valid, false);
    assert.equal(bareRoute.diagnosis?.type, "upstream_ambiguous_auth_or_quota");
    assert.equal(bareRoute.diagnosis?.code, "401");

    // 2. Empty-body 401 on /v1/chat/completions fallback (after /v1/models 404)
    let fallbackCall = 0;
    globalThis.fetch = (async () => {
      fallbackCall += 1;
      if (fallbackCall === 1) return new Response("not found", { status: 404 });
      return new Response("", { status: 401 });
    }) as typeof fetch;

    const emptyRoute = (await testSingleConnection(created.id)) as {
      valid: boolean;
      diagnosis?: { type?: string };
    };
    assert.equal(emptyRoute.valid, false);
    assert.equal(emptyRoute.diagnosis?.type, "upstream_ambiguous_auth_or_quota");

    // 3. Explicit auth-failure 401s stay classified as upstream_auth_error
    for (const payload of [
      JSON.stringify({ detail: "Invalid API key" }),
      JSON.stringify({ error: { message: "API key revoked" } }),
      JSON.stringify({ message: "Token invalid" }),
      "Access denied",
    ]) {
      globalThis.fetch = (async () => new Response(payload, { status: 401 })) as typeof fetch;
      const explicitValidation = (await validateProviderApiKey({
        provider: "mistral-vibe",
        apiKey: "vibe-probe-key",
      })) as { valid: boolean; statusCode?: number };
      assert.equal(explicitValidation.valid, false);
      assert.equal(explicitValidation.statusCode, 401);

      const explicitRoute = (await testSingleConnection(created.id)) as {
        valid: boolean;
        diagnosis?: { type?: string };
      };
      assert.equal(explicitRoute.valid, false);
      assert.equal(explicitRoute.diagnosis?.type, "upstream_auth_error", payload);
    }

    // 4. Regression guard: plain `mistral` keeps its existing validation error shape
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ detail: "Unauthorized" }), { status: 401 })) as typeof fetch;
    const plainMistral = (await validateProviderApiKey({
      provider: "mistral",
      apiKey: "studio-key",
    })) as { valid: boolean; error?: string };
    assert.equal(plainMistral.valid, false);
    assert.equal(plainMistral.error, "Invalid API key");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("[P2-4] egress & transformRequest strip trailing assistant exposed after orphan tool removal", async () => {
  const executor = await getExecutor("mistral-vibe");
  const orphanToolMessages = [
    { role: "user", content: "run the check" },
    { role: "assistant", content: "sure, let me look" },
    { role: "tool", tool_call_id: "orphan_call_1", content: "stale tool output" },
  ];

  // Full execute() egress path
  const captured = await captureEgress(executor, {
    model: "mistral-medium-3-5",
    body: { model: "mistral-medium-3-5", messages: orphanToolMessages },
    stream: false,
    credentials: { apiKey: "vibe-test-key" },
  });
  const egressMessages = captured.body.messages as Array<Record<string, unknown>>;
  assert.deepEqual(
    egressMessages.map((m) => m.role),
    ["user"]
  );

  // Direct transformRequest() handles the same sequence idempotently
  const direct = executor.transformRequest(
    "mistral-medium-3-5",
    { model: "mistral-medium-3-5", messages: orphanToolMessages },
    false,
    {}
  ) as { messages: Array<Record<string, unknown>> };
  assert.deepEqual(
    direct.messages.map((m) => m.role),
    ["user"]
  );

  // Valid matched tool turn ending on `tool` is preserved (valid for Mistral)
  const validToolMessages = [
    { role: "user", content: "run the check" },
    {
      role: "assistant",
      content: "",
      tool_calls: [
        { id: "call_ok", type: "function", function: { name: "ping", arguments: "{}" } },
      ],
    },
    { role: "tool", tool_call_id: "call_ok", content: "pong" },
  ];
  const validCaptured = await captureEgress(executor, {
    model: "mistral-medium-3-5",
    body: { model: "mistral-medium-3-5", messages: validToolMessages },
    stream: false,
    credentials: { apiKey: "vibe-test-key" },
  });
  assert.deepEqual(
    (validCaptured.body.messages as Array<Record<string, unknown>>).map((m) => m.role),
    ["user", "assistant", "tool"]
  );

  // contextManager recognizes mistral-vibe directly too
  assert.deepEqual(
    stripTrailingAssistantForProvider(
      [
        { role: "user", content: "hi" },
        { role: "assistant", content: "prefill" },
      ],
      "mistral-vibe"
    ),
    [{ role: "user", content: "hi" }]
  );
});
