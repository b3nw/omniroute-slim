import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-v1beta-models-"));
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.API_KEY_SECRET = process.env.API_KEY_SECRET || "v1beta-models-test-secret";

const core = await import("../../src/lib/db/core.ts");
const modelsDb = await import("../../src/lib/db/models.ts");
const providersDb = await import("../../src/lib/db/providers.ts");
const v1betaModelsRoute = await import("../../src/app/api/v1beta/models/route.ts");

let connSeq = 0;

/** Distinct keys per call: a reused apiKey would dedupe onto the same connection row. */
async function addActiveConnection(
  provider: string,
  options: { isActive?: boolean } = {}
): Promise<{ id: string }> {
  return (await providersDb.createProviderConnection({
    provider,
    authType: "apikey",
    apiKey: `test-key-${provider}-${++connSeq}`,
    isActive: options.isActive ?? true,
    testStatus: "active",
  })) as { id: string };
}

async function resetStorage() {
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  fs.mkdirSync(TEST_DATA_DIR, { recursive: true });
}

test.beforeEach(async () => {
  await resetStorage();
});

test.after(async () => {
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test("v1beta models route deduplicates custom models against built-in and synced entries", async () => {
  // #2483: the route now lists only models whose provider has an active connection.
  const openai = await addActiveConnection("openai");
  await modelsDb.replaceSyncedAvailableModelsForConnection("openai", openai.id, [
    {
      id: "gpt-4o",
      name: "GPT-4o From Sync",
      source: "imported",
    },
    {
      id: "review-sync-only",
      name: "Review Sync Only",
      source: "imported",
    },
  ]);
  await modelsDb.addCustomModel("openai", "gpt-4o", "GPT-4o Manual Duplicate");
  await modelsDb.addCustomModel("openai", "review-sync-only", "Review Manual Duplicate");
  await modelsDb.addCustomModel("openai", "review-manual-only", "Review Manual Only");

  const response = await v1betaModelsRoute.GET();
  const body = (await response.json()) as { models: Array<{ name: string }> };
  const names = body.models.map((model) => model.name);

  assert.equal(response.status, 200);
  assert.equal(names.filter((name) => name === "models/openai/gpt-4o").length, 1);
  assert.equal(names.filter((name) => name === "models/openai/review-sync-only").length, 1);
  assert.equal(names.filter((name) => name === "models/openai/review-manual-only").length, 1);
});

test("v1beta models route excludes providers without an active connection (#2483)", async () => {
  // No connections configured at all → no built-in catalog models should leak.
  const emptyResp = await v1betaModelsRoute.GET();
  const emptyBody = (await emptyResp.json()) as { models: Array<{ name: string }> };
  assert.equal(emptyResp.status, 200);
  assert.equal(emptyBody.models.length, 0, "no active connections → empty model list");

  // Configure ONLY an anthropic connection; custom models for an unconfigured provider
  // (kie) must NOT appear, while anthropic catalog models do.
  await addActiveConnection("anthropic");
  await modelsDb.addCustomModel("kie", "claude-opus-4-7", "Kie Claude Opus");
  const resp = await v1betaModelsRoute.GET();
  const body = (await resp.json()) as { models: Array<{ name: string }> };
  const names = body.models.map((m) => m.name);
  assert.ok(!names.some((n) => n.startsWith("models/kie/")), "unconfigured kie must be excluded");
  assert.ok(
    names.some((n) => n.startsWith("models/anthropic/")),
    "configured anthropic must be present"
  );
});

test("v1beta models route never advertises non-chat custom or synced models as generateContent", async () => {
  const openai = await addActiveConnection("openai");
  const gemini = await addActiveConnection("gemini");
  await modelsDb.replaceSyncedAvailableModelsForConnection("gemini", gemini.id, [
    { id: "gemini-2.5-flash", name: "Gemini 2.5 Flash", supportedEndpoints: ["chat"] },
    { id: "gemini-embedding-001", name: "Gemini Embedding", supportedEndpoints: ["embeddings"] },
  ]);
  await modelsDb.replaceSyncedAvailableModelsForConnection("openai", openai.id, [
    { id: "synced-embed-a", supportedEndpoints: ["embeddings"] },
    { id: "synced-rerank-b", supportedEndpoints: ["rerank"] },
    { id: "synced-dual-c", supportedEndpoints: ["embeddings"] },
  ]);
  // Raw row: legacy untagged entries (missing / empty supportedEndpoints) cannot
  // come from addCustomModel, which defaults to ["chat"].
  const customModels = [
    { id: "imp-embed", source: "imported", supportedEndpoints: ["embeddings"] },
    { id: "imp-image", source: "imported", supportedEndpoints: ["images"] },
    { id: "man-embed", source: "manual", supportedEndpoints: ["embeddings"] },
    { id: "man-image", source: "manual", supportedEndpoints: ["images"] },
    { id: "dall-e-3", source: "manual", supportedEndpoints: ["chat"] },
    { id: "synced-embed-a", source: "imported" },
    { id: "synced-rerank-b", source: "manual", supportedEndpoints: [] },
    { id: "synced-dual-c", source: "manual", supportedEndpoints: ["chat"] },
    { id: "manual-chat", source: "manual", supportedEndpoints: ["chat"] },
    { id: "legacy-chat", source: "manual" },
  ];
  core
    .getDbInstance()
    .prepare(
      "INSERT OR REPLACE INTO key_value (namespace, key, value) VALUES ('customModels', ?, ?)"
    )
    .run("openai", JSON.stringify(customModels));

  const response = await v1betaModelsRoute.GET();
  assert.equal(response.status, 200);
  const body = (await response.json()) as {
    models: Array<{ name: string; supportedGenerationMethods: string[] }>;
  };
  const generateContent = body.models
    .filter((model) => model.supportedGenerationMethods.includes("generateContent"))
    .map((model) => model.name);

  for (const name of [
    "models/gemini/gemini-2.5-flash",
    "models/openai/synced-dual-c",
    "models/openai/manual-chat",
    "models/openai/legacy-chat",
  ]) {
    assert.ok(generateContent.includes(name), `${name} must be advertised`);
  }
  for (const name of [
    "models/gemini/gemini-embedding-001",
    "models/openai/imp-embed",
    "models/openai/imp-image",
    "models/openai/man-embed",
    "models/openai/man-image",
    "models/openai/dall-e-3",
    "models/openai/synced-embed-a",
    "models/openai/synced-rerank-b",
  ]) {
    assert.ok(!generateContent.includes(name), `${name} must not be advertised as chat`);
  }
});

// ── R6 [P2] merge only ACTIVE connections' catalogs, independent of id order ──

type SyncedRow = { id: string; supportedEndpoints: string[] };
const chatRow = (id: string): SyncedRow => ({ id, supportedEndpoints: ["chat"] });
const embedRow = (id: string): SyncedRow => ({ id, supportedEndpoints: ["embeddings"] });

async function listGenerateContent(): Promise<string[]> {
  const response = await v1betaModelsRoute.GET();
  assert.equal(response.status, 200);
  const body = (await response.json()) as {
    models: Array<{ name: string; supportedGenerationMethods: string[] }>;
  };
  return body.models
    .filter((model) => model.supportedGenerationMethods.includes("generateContent"))
    .map((model) => model.name);
}

async function sync(provider: string, connectionId: string, rows: SyncedRow[]) {
  await modelsDb.replaceSyncedAvailableModelsForConnection(provider, connectionId, rows);
}

/** Two active connections for one provider, returned as [lowId, highId]. */
async function sortedActivePair(provider: string): Promise<[string, string]> {
  const ids = [(await addActiveConnection(provider)).id, (await addActiveConnection(provider)).id];
  ids.sort();
  return [ids[0], ids[1]];
}

/**
 * `count` connections sorted by id, the highest disabled (last-row-wins would pick it).
 * Deterministic: no retry loop, the disabled id always sorts after every active one.
 */
async function sortedWithDisabledLast(provider: string, count: number): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < count; i++) ids.push((await addActiveConnection(provider)).id);
  ids.sort();
  await providersDb.updateProviderConnection(ids[ids.length - 1], { isActive: false });
  return ids;
}

function writeCustomModels(provider: string, models: Array<Record<string, unknown>>) {
  core
    .getDbInstance()
    .prepare(
      "INSERT OR REPLACE INTO key_value (namespace, key, value) VALUES ('customModels', ?, ?)"
    )
    .run(provider, JSON.stringify(models));
}

const untaggedVllmCustom = [
  { id: "shared-model", source: "manual" },
  { id: "embed-only", source: "manual" },
];

function countName(names: string[], name: string): number {
  return names.filter((entry) => entry === name).length;
}

test("[P2] two active vllm hosts on different surfaces keep the chat model in both id orders", async () => {
  for (const chatSortsFirst of [true, false]) {
    await resetStorage();
    const [lowId, highId] = await sortedActivePair("vllm");
    const [chatId, embedId] = chatSortsFirst ? [lowId, highId] : [highId, lowId];
    await sync("vllm", chatId, [chatRow("shared-model")]);
    await sync("vllm", embedId, [embedRow("shared-model"), embedRow("embed-only")]);
    writeCustomModels("vllm", untaggedVllmCustom);

    const names = await listGenerateContent();
    const label = chatSortsFirst ? "chat < embeddings" : "embeddings < chat";
    assert.equal(countName(names, "models/vllm/shared-model"), 1, `${label}: ${names}`);
    assert.ok(!names.includes("models/vllm/embed-only"), `${label}: ${names}`);
  }
});

test("[P2] a disabled vllm embeddings sibling never clobbers an active chat model", async () => {
  const [active, disabled] = await sortedWithDisabledLast("vllm", 2);
  await sync("vllm", active, [chatRow("shared-model")]);
  await sync("vllm", disabled, [embedRow("shared-model")]);
  const names = await listGenerateContent();
  assert.equal(countName(names, "models/vllm/shared-model"), 1, `${names}`);
});

test("[P2] a disabled vllm sibling never poisons an untagged custom model", async () => {
  const [, disabled] = await sortedWithDisabledLast("vllm", 2);
  await sync("vllm", disabled, [embedRow("shared-model")]);
  writeCustomModels("vllm", [{ id: "shared-model", source: "manual" }]);
  const names = await listGenerateContent();
  assert.equal(countName(names, "models/vllm/shared-model"), 1, `${names}`);
});

test("[P2] gemini merges active catalogs in both id orders and ignores a disabled sibling", async () => {
  for (const chatSortsFirst of [true, false]) {
    await resetStorage();
    const [lowId, highId, disabledId] = await sortedWithDisabledLast("gemini", 3);
    const [chatId, embedId] = chatSortsFirst ? [lowId, highId] : [highId, lowId];
    await sync("gemini", chatId, [chatRow("gemini-shared")]);
    await sync("gemini", embedId, [embedRow("gemini-shared"), embedRow("gemini-embed-only")]);
    await sync("gemini", disabledId, [embedRow("gemini-shared")]);

    const names = await listGenerateContent();
    const label = chatSortsFirst ? "chat < embeddings" : "embeddings < chat";
    assert.equal(countName(names, "models/gemini/gemini-shared"), 1, `${label}: ${names}`);
    assert.ok(!names.includes("models/gemini/gemini-embed-only"), `${label}: ${names}`);
  }
});
