/**
 * R11 (Codex Round 10):
 * - [P1] Ollama serves `base` and `base:latest` as one model, so per-model lockouts,
 *   cooldowns, exclusions and allowlists must hold for both spellings on every runtime
 *   path (credential selection, session-affinity pins, resilience explain);
 * - [P2-1] an embeddings-only sibling host's metadata never bleeds into chat dispatch.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-ollama-rules-"));
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.APP_LOG_TO_FILE = "false";
process.env.REQUIRE_API_KEY = "false";
if (!process.env.API_KEY_SECRET) process.env.API_KEY_SECRET = "ollama-rules-test-secret";

const core = await import("../../src/lib/db/core.ts");
const apiKeysDb = await import("../../src/lib/db/apiKeys.ts");
const providersDb = await import("../../src/lib/db/providers.ts");
const modelsDb = await import("../../src/lib/db/models.ts");
const affinityDb = await import("../../src/lib/db/sessionAccountAffinity.ts");
const auth = await import("../../src/sse/services/auth.ts");
const pin = await import("../../src/sse/services/sessionAffinityPin.ts");
const { inspectTargetResilience } = await import("../../src/lib/usage/resilienceExplain.ts");
const modelService = await import("../../src/sse/services/model.ts");
const {
  clearAllModelLockouts,
  clearModelLock,
  decayModelFailureCount,
  getModelLockoutInfo,
  isModelLocked,
  lockExactModel,
  lockModel,
  recordModelLockoutFailure,
} = await import("../../open-sse/services/accountFallback.ts");

const OLLAMA = "ollama-local";
const LLAMA = "llama3.2";
const LLAMA_LATEST = "llama3.2:latest";
const CONN = "conn-ollama-r11";

type SyncedEntry = Record<string, unknown> & { id: string };

async function resetStorage() {
  clearAllModelLockouts();
  core.resetDbInstance();
  apiKeysDb.resetApiKeyState();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  fs.mkdirSync(TEST_DATA_DIR, { recursive: true });
}

test.beforeEach(resetStorage);

test.after(() => {
  clearAllModelLockouts();
  core.resetDbInstance();
  apiKeysDb.resetApiKeyState();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

// ── [P1] lockout / cooldown symmetry in accountFallback ─────────────────────

test("[P1] a `:latest` lock blocks the bare id under both Ollama provider spellings", () => {
  lockModel(OLLAMA, CONN, LLAMA_LATEST, "rate_limit", 60_000);
  assert.equal(isModelLocked(OLLAMA, CONN, LLAMA), true, "ollama-local bare");
  assert.equal(isModelLocked("ollama", CONN, LLAMA), true, "ollama bare");
  assert.notEqual(getModelLockoutInfo("ollama", CONN, LLAMA), null, "lockout info");
});

test("[P1] a bare lock blocks `:latest`, and exact locks unify too", () => {
  lockModel("ollama", CONN, LLAMA, "rate_limit", 60_000);
  assert.equal(isModelLocked(OLLAMA, CONN, LLAMA_LATEST), true, "bare lock → :latest");
  clearAllModelLockouts();
  lockExactModel(OLLAMA, CONN, LLAMA_LATEST, "not_found", 60_000);
  assert.equal(isModelLocked("ollama", CONN, LLAMA), true, "exact :latest lock → bare");
});

test("[P1] failure escalation, decay and clear share one Ollama key", () => {
  recordModelLockoutFailure(OLLAMA, CONN, LLAMA_LATEST, "rate_limit", 429, 60_000);
  assert.equal(isModelLocked("ollama", CONN, LLAMA), true, "recorded under :latest");
  const second = recordModelLockoutFailure("ollama", CONN, LLAMA, "rate_limit", 429, 60_000);
  assert.equal(second.failureCount, 2, "escalates across spellings");
  assert.deepEqual(decayModelFailureCount("ollama", CONN, LLAMA), {
    cleared: false,
    newFailureCount: 1,
  });
  assert.equal(clearModelLock("ollama", CONN, LLAMA), true, "clears the :latest lock");
  assert.equal(isModelLocked(OLLAMA, CONN, LLAMA_LATEST), false);
});

test("[P1] control: explicit tags and non-Ollama providers stay isolated", () => {
  lockModel(OLLAMA, CONN, "llama3.2:8b", "rate_limit", 60_000);
  assert.equal(isModelLocked(OLLAMA, CONN, LLAMA), false, "8b never locks bare");
  assert.equal(isModelLocked(OLLAMA, CONN, LLAMA_LATEST), false, "8b never locks :latest");
  lockModel("openai", CONN, "gpt-4o:latest", "rate_limit", 60_000);
  assert.equal(isModelLocked("openai", CONN, "gpt-4o"), false, "openai keeps :latest");
  assert.equal(isModelLocked("openai", CONN, "gpt-4o:latest"), true, "control: exact openai");
});

// ── [P1] DB-backed runtime callers ──────────────────────────────────────────

async function createHost(
  name: string,
  models: SyncedEntry[],
  options: { provider?: string; priority?: number; port: number; psd?: object }
): Promise<string> {
  const provider = options.provider ?? OLLAMA;
  const created = (await providersDb.createProviderConnection({
    provider,
    authType: "none",
    name,
    isActive: true,
    testStatus: "active",
    priority: options.priority ?? 1,
    providerSpecificData: { baseUrl: `http://127.0.0.1:${options.port}/v1`, ...options.psd },
  })) as { id: string };
  await modelsDb.replaceSyncedAvailableModelsForConnection(provider, created.id, models);
  return created.id;
}

const chatLatest = [{ id: LLAMA_LATEST, name: LLAMA_LATEST, supportedEndpoints: ["chat"] }];

async function seedPair(psdA: object = {}) {
  const hostA = await createHost("A", chatLatest, { priority: 1, port: 18611, psd: psdA });
  const hostB = await createHost("B", chatLatest, { priority: 2, port: 18612 });
  return { hostA, hostB };
}

async function selectedFor(model: string): Promise<string | null> {
  const selected = (await auth.getProviderCredentials(OLLAMA, null, null, model)) as {
    connectionId?: string;
  } | null;
  return selected?.connectionId ?? null;
}

test("[P1] getProviderCredentials honors `:latest` exclusions for the bare id", async () => {
  const { hostB } = await seedPair({ excludedModels: [LLAMA_LATEST] });
  assert.equal(await selectedFor(LLAMA), hostB);
});

test("[P1] getProviderCredentials honors bare exclusions for the `:latest` id", async () => {
  const { hostB } = await seedPair({ excludedModels: [LLAMA] });
  assert.equal(await selectedFor(LLAMA_LATEST), hostB);
});

test("[P1] getProviderCredentials permits the bare id under a `:latest` allowlist", async () => {
  const only = await createHost("only", chatLatest, {
    port: 18613,
    psd: { allowedModels: [LLAMA_LATEST] },
  });
  assert.equal(await selectedFor(LLAMA), only);
});

test("[P1] getProviderCredentials skips a host whose `:latest` model is locked", async () => {
  const { hostA, hostB } = await seedPair();
  assert.equal(await selectedFor(LLAMA), hostA, "control: priority host first");
  lockModel(OLLAMA, hostA, LLAMA_LATEST, "rate_limit", 60_000);
  assert.equal(await selectedFor(LLAMA), hostB);
});

const SESSION = "r11-ollama-session";
type PinParams = Parameters<typeof pin.applySessionAffinityPin>[0];

function pinParams(psd: object): PinParams {
  return {
    forcedConnectionId: "forced-conn",
    options: { sessionKey: SESSION },
    sessionAffinityTtlMs: 60_000,
    connections: [
      { id: "pinned-conn", providerSpecificData: psd },
      { id: "forced-conn", providerSpecificData: {} },
    ],
    provider: OLLAMA,
    requestedModel: LLAMA,
    excludedConnectionIds: new Set<string>(),
    isTerminalConnectionStatus: () => false,
    isCodexScopeUnavailable: () => false,
    isQuotaPolicyBlocked: () => false,
  };
}

test("[P1] a session pin never overrides onto an Ollama host blocking the bare id", () => {
  affinityDb.upsertSessionAccountAffinity(SESSION, OLLAMA, "pinned-conn", Date.now(), 60_000);
  assert.equal(pin.applySessionAffinityPin(pinParams({})), "pinned-conn", "control");
  const excluded = pinParams({ excludedModels: [LLAMA_LATEST] });
  assert.equal(pin.applySessionAffinityPin(excluded), null, "excluded :latest");
  lockModel(OLLAMA, "pinned-conn", LLAMA_LATEST, "rate_limit", 60_000);
  assert.equal(pin.applySessionAffinityPin(pinParams({})), null, "locked :latest");
});

async function skipCodes(provider: string, model: string, psd: object): Promise<string[]> {
  const explanation = await inspectTargetResilience({
    provider,
    model,
    providerConnections: [{ id: "c1", testStatus: "active", providerSpecificData: psd }],
  });
  return explanation.skipReasons.map((reason) => reason.code);
}

test("[P1] resilience explain applies Ollama `:latest` rules to the bare id", async () => {
  const exclude = { excludedModels: [LLAMA_LATEST] };
  assert.ok((await skipCodes(OLLAMA, LLAMA, exclude)).includes("model_excluded"), "ollama-local");
  assert.ok((await skipCodes("ollama", LLAMA, exclude)).includes("model_excluded"), "ollama");
  const allow = { allowedModels: [LLAMA_LATEST] };
  assert.ok(!(await skipCodes(OLLAMA, LLAMA, allow)).includes("model_not_allowed"), "allowed");
  const tagged = await skipCodes(OLLAMA, "llama3.2:8b", { allowedModels: [LLAMA] });
  assert.ok(tagged.includes("model_not_allowed"), "control: explicit tag stays distinct");
});

// ── [P2-1] chat dispatch metadata ignores non-chat sibling hosts ────────────

const SHARED = "shared-model";
const EMBED_META = {
  id: SHARED,
  name: SHARED,
  supportedEndpoints: ["embeddings"],
  targetFormat: "responses",
  apiFormat: "responses",
  supportsVision: true,
};

async function seedSurfaceHosts(provider: string, chatFirst: boolean, chatExtra: object = {}) {
  await resetStorage();
  const chatRow = { id: SHARED, name: SHARED, supportedEndpoints: ["chat"], ...chatExtra };
  const ids = [
    await createHost("h1", [], { provider, port: 18621 }),
    await createHost("h2", [], { provider, port: 18622 }),
  ].sort();
  const [chatId, embedId] = chatFirst ? ids : [ids[1], ids[0]];
  await modelsDb.replaceSyncedAvailableModelsForConnection(provider, chatId, [chatRow]);
  await modelsDb.replaceSyncedAvailableModelsForConnection(provider, embedId, [EMBED_META]);
}

async function chatInfo(provider: string): Promise<Record<string, unknown>> {
  return (await modelService.getModelInfo(`${provider}/${SHARED}`)) as Record<string, unknown>;
}

test("[P2-1] an embeddings-only sibling's formats/vision never reach chat dispatch", async () => {
  for (const provider of ["vllm", OLLAMA]) {
    for (const chatFirst of [true, false]) {
      await seedSurfaceHosts(provider, chatFirst);
      const info = await chatInfo(provider);
      const label = `${provider} ${chatFirst ? "chat < embeddings" : "embeddings < chat"}`;
      assert.equal(info.provider, provider, `${label}: ${JSON.stringify(info)}`);
      assert.notEqual(info.targetFormat, "responses", `${label}: ${JSON.stringify(info)}`);
      assert.notEqual(info.apiFormat, "responses", `${label}: ${JSON.stringify(info)}`);
      assert.notEqual(info.supportsVision, true, `${label}: ${JSON.stringify(info)}`);
    }
  }
});

test("[P2-1] control: the chat host's own targetFormat still reaches chat dispatch", async () => {
  for (const chatFirst of [true, false]) {
    await seedSurfaceHosts("vllm", chatFirst, { targetFormat: "responses" });
    const info = await chatInfo("vllm");
    assert.equal(info.targetFormat, "responses", JSON.stringify(info));
  }
});
