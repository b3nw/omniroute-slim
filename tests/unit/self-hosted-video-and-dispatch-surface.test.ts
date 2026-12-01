/**
 * R10 (Codex Round 9) self-hosted surface fixes:
 * - [P2-1] a self-hosted video model (vllm) selects credentials on the "videos" surface,
 *   for the direct route and the video combo; upscale selects on "images";
 * - [P2-2] synced/direct Ollama and LM Studio embeddings honor a reverse-proxy prefix;
 * - [P2-4] bare-model inference reads the synced catalog in ONE SQLite json_each scan.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-video-dispatch-"));
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.APP_LOG_TO_FILE = "false";
process.env.REQUIRE_API_KEY = "false";
if (!process.env.API_KEY_SECRET) process.env.API_KEY_SECRET = "video-dispatch-test-secret";
process.env.JWT_SECRET = process.env.JWT_SECRET || "video-dispatch-test-jwt-secret";

const core = await import("../../src/lib/db/core.ts");
const apiKeysDb = await import("../../src/lib/db/apiKeys.ts");
const providersDb = await import("../../src/lib/db/providers.ts");
const modelsDb = await import("../../src/lib/db/models.ts");
const { createCombo } = await import("../../src/lib/db/combos.ts");
const videoRoute = await import("../../src/app/api/v1/videos/generations/route.ts");
const { resolveVideoModelTarget } =
  await import("../../src/app/api/v1/_shared/videoModelResolution.ts");
const { executeVideoCombo } = await import("../../open-sse/services/videoCombo.ts");
const embeddingService = await import("../../src/lib/embeddings/service.ts");
const urlSanitize = await import("../../open-sse/utils/urlSanitize.ts");
const policy = await import("../../open-sse/services/modelEndpointPolicy.ts");
const activeSyncedCatalog = await import("../../src/lib/db/models/activeSyncedCatalog.ts");
const { getModelInfoCore } = await import("../../open-sse/services/model.ts");

const originalFetch = globalThis.fetch;
const VIDEO_MODEL = "wan2.1-t2v";
const HOST_A = "http://10.20.0.1:8000/v1";
const HOST_B = "http://10.20.0.2:8000/v1";

type SyncedEntry = { id: string; name?: string; supportedEndpoints?: string[] };
const tagged = (id: string, ...supportedEndpoints: string[]): SyncedEntry => ({
  id,
  name: id,
  supportedEndpoints,
});

async function resetStorage() {
  globalThis.fetch = originalFetch;
  core.resetDbInstance();
  apiKeysDb.resetApiKeyState();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  fs.mkdirSync(TEST_DATA_DIR, { recursive: true });
}

test.beforeEach(resetStorage);

test.after(() => {
  globalThis.fetch = originalFetch;
  core.resetDbInstance();
  apiKeysDb.resetApiKeyState();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

/** Record every upstream URL; embeddings answer a vector, everything else a video. */
function installUpstreamMock(): string[] {
  const urls: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input);
    urls.push(url);
    if (url.endsWith("/embeddings")) {
      return Response.json({
        object: "list",
        data: [{ object: "embedding", embedding: [0.1, 0.2], index: 0 }],
        usage: { prompt_tokens: 1, total_tokens: 1 },
      });
    }
    return Response.json({ created: 1, data: [{ url: "https://cdn.example/v.mp4" }] });
  }) as typeof fetch;
  return urls;
}

async function createHost(
  provider: string,
  name: string,
  baseUrl: string,
  models: SyncedEntry[] | null,
  options: { priority?: number; apiKey?: string; active?: boolean } = {}
): Promise<string> {
  const created = (await providersDb.createProviderConnection({
    provider,
    authType: options.apiKey ? "apikey" : "none",
    ...(options.apiKey ? { apiKey: options.apiKey } : {}),
    name,
    isActive: options.active ?? true,
    testStatus: "active",
    priority: options.priority ?? 1,
    providerSpecificData: { baseUrl },
  })) as { id: string };
  if (models) {
    await modelsDb.replaceSyncedAvailableModelsForConnection(provider, created.id, models);
  }
  return created.id;
}

async function addImportedVideoModel(modelId: string, endpoints: string[] = ["videos"]) {
  await modelsDb.addCustomModel("vllm", modelId, modelId, "imported", "video", endpoints);
}

function postVideo(model: string) {
  return videoRoute.POST(
    new Request("http://localhost/api/v1/videos/generations", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model, prompt: "a cat playing piano" }),
    })
  );
}

const silentLog = { debug() {}, info() {}, warn() {}, error() {} };

// ── [P2-1] self-hosted video credential selection ───────────────────────────

test("[P2-1] the video surface accepts every video dialect, chat never does", () => {
  const isSupported = policy.isModelSupportedOnSurface as (
    provider: string,
    model: { id: string; supportedEndpoints?: string[] },
    surface: string
  ) => boolean;
  const video = (tag: string) => ({ id: VIDEO_MODEL, supportedEndpoints: [tag] });
  assert.equal(isSupported("vllm", video("chat"), "chat"), true, "control: chat tag on chat");
  for (const tag of ["video", "videos", "videos/generations", "/v1/videos/generations"]) {
    assert.equal(isSupported("vllm", video(tag), "videos"), true, tag);
    assert.equal(isSupported("vllm", video(tag), "chat"), false, `${tag} on chat`);
  }
  for (const tag of ["embeddings", "images", "chat"]) {
    assert.equal(isSupported("vllm", video(tag), "videos"), false, `${tag} on videos`);
  }
});

test("[P2-1] a self-hosted vllm video host serves its imported video model (HTTP 200)", async () => {
  await createHost("vllm", "video host", HOST_B, [tagged(VIDEO_MODEL, "videos")], {
    apiKey: "vllm-key",
  });
  await addImportedVideoModel(VIDEO_MODEL);
  const urls = installUpstreamMock();
  const response = await postVideo(`vllm/${VIDEO_MODEL}`);
  const text = await response.clone().text();
  assert.equal(response.status, 200, text);
  assert.ok(!text.includes("No credentials for custom video provider"), text);
  assert.ok(urls.length > 0, "the upstream video host was called");
  assert.ok(
    urls.every((url) => url.startsWith(HOST_B.slice(0, -3))),
    JSON.stringify(urls)
  );
});

test("[P2-1] custom video models resolve from any normalized video endpoint dialect", async () => {
  await addImportedVideoModel("wan2.1-t2v-v1", ["/v1/videos/generations"]);
  await addImportedVideoModel("wan2.1-chat", ["chat"]);
  assert.deepEqual(await resolveVideoModelTarget("vllm/wan2.1-chat"), {
    provider: null,
    model: null,
    isCustomModel: false,
  });
  assert.deepEqual(await resolveVideoModelTarget("vllm/wan2.1-t2v-v1"), {
    provider: "vllm",
    model: "wan2.1-t2v-v1",
    isCustomModel: true,
  });
});

test("[P2-1] a chat-only priority host never shadows the sibling video host", async () => {
  await createHost("vllm", "chat host", HOST_A, [tagged("chat-only", "chat")], {
    priority: 1,
    apiKey: "vllm-a",
  });
  await createHost("vllm", "video host", HOST_B, [tagged(VIDEO_MODEL, "videos")], {
    priority: 2,
    apiKey: "vllm-b",
  });
  await addImportedVideoModel(VIDEO_MODEL);
  const urls = installUpstreamMock();
  const response = await postVideo(`vllm/${VIDEO_MODEL}`);
  assert.equal(response.status, 200, await response.clone().text());
  assert.ok(urls.length > 0, "dispatched");
  assert.ok(
    urls.every((url) => url.startsWith(HOST_B.slice(0, -3))),
    `only host B: ${JSON.stringify(urls)}`
  );
});

test("[P2-1] control: an embeddings-only host never serves the video model", async () => {
  await createHost("vllm", "embed host", HOST_A, [tagged(VIDEO_MODEL, "embeddings")], {
    apiKey: "vllm-e",
  });
  await addImportedVideoModel(VIDEO_MODEL);
  const urls = installUpstreamMock();
  const response = await postVideo(`vllm/${VIDEO_MODEL}`);
  const text = await response.clone().text();
  assert.equal(response.status, 400, text);
  assert.match(text, /No credentials for custom video provider: vllm/);
  assert.deepEqual(urls, []);
});

test("[P2-1] a video combo reaches the self-hosted vllm video host", async () => {
  await createHost("vllm", "video host", HOST_B, [tagged(VIDEO_MODEL, "videos")], {
    apiKey: "vllm-key",
  });
  await addImportedVideoModel(VIDEO_MODEL);
  await createCombo({
    name: "vllm-video-combo",
    strategy: "priority",
    models: [`vllm/${VIDEO_MODEL}`],
  });
  const urls = installUpstreamMock();
  const request = new Request("http://localhost/api/v1/videos/generations", { method: "POST" });
  const response = await executeVideoCombo(
    "vllm-video-combo",
    { model: "vllm-video-combo", prompt: "a cat playing piano" },
    { request, policy: { apiKeyInfo: { id: "k", name: "k" } } },
    Date.now(),
    silentLog
  );
  assert.equal(response.status, 200, await response.clone().text());
  assert.ok(urls.length > 0 && urls.every((url) => url.startsWith(HOST_B.slice(0, -3))));
});

test("[P2-1] upscale selects credentials on the images surface", () => {
  const source = fs.readFileSync("src/app/api/v1/images/upscale/route.ts", "utf8");
  assert.match(
    source,
    /getProviderCredentialsWithQuotaPreflight\([^;]*?\{ surface: "images" \}\s*\)/,
    'upscale passes { surface: "images" }'
  );
});

// ── R11 [P2-2] synced-only video models (absent from customModels) ──────────

/** Like installUpstreamMock, but also records each upstream JSON body's `model`. */
function installModelRecordingMock(): { urls: string[]; models: unknown[] } {
  const urls = installUpstreamMock();
  const models: unknown[] = [];
  const recordUrl = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    try {
      models.push((JSON.parse(String(init?.body ?? "")) as { model?: unknown }).model);
    } catch {
      models.push(undefined);
    }
    return recordUrl(input, init);
  }) as typeof fetch;
  return { urls, models };
}

async function runVideoCombo(name: string, model: string) {
  await createCombo({ name, strategy: "priority", models: [model] });
  const request = new Request("http://localhost/api/v1/videos/generations", { method: "POST" });
  return executeVideoCombo(
    name,
    { model: name, prompt: "a cat playing piano" },
    { request, policy: { apiKeyInfo: { id: "k", name: "k" } } },
    Date.now(),
    silentLog
  );
}

async function seedChatAndSyncedVideoHosts(): Promise<string> {
  await createHost("vllm", "chat host", HOST_A, [tagged("chat-only", "chat")], {
    priority: 1,
    apiKey: "vllm-a",
  });
  return createHost("vllm", "video host", HOST_B, [tagged(VIDEO_MODEL, "videos")], {
    priority: 2,
    apiKey: "vllm-b",
  });
}

const onlyHostB = (urls: string[]) =>
  urls.length > 0 && urls.every((url) => url.startsWith(HOST_B.slice(0, -3)));

test("[P2-2] a synced-only video model resolves to its video host", async () => {
  const videoHostId = await seedChatAndSyncedVideoHosts();
  assert.deepEqual(await resolveVideoModelTarget(`vllm/${VIDEO_MODEL}`), {
    provider: "vllm",
    model: VIDEO_MODEL,
    isCustomModel: true,
    allowedConnectionIds: [videoHostId],
  });
});

test("[P2-2] the direct route dispatches a synced-only video model to its video host", async () => {
  await seedChatAndSyncedVideoHosts();
  const urls = installUpstreamMock();
  const response = await postVideo(`vllm/${VIDEO_MODEL}`);
  assert.equal(response.status, 200, await response.clone().text());
  assert.ok(onlyHostB(urls), `only host B: ${JSON.stringify(urls)}`);
});

test("[P2-2] a video combo selects only the synced video host", async () => {
  await seedChatAndSyncedVideoHosts();
  const urls = installUpstreamMock();
  const response = await runVideoCombo("vllm-synced-video", `vllm/${VIDEO_MODEL}`);
  assert.equal(response.status, 200, await response.clone().text());
  assert.ok(onlyHostB(urls), `only host B: ${JSON.stringify(urls)}`);
});

test("[P2-2] an `ollama/` alias dispatches the bare upstream video model id", async () => {
  await createHost("ollama-local", "ollama video", HOST_B, [tagged(VIDEO_MODEL, "videos")]);
  const direct = installModelRecordingMock();
  const response = await postVideo(`ollama/${VIDEO_MODEL}`);
  assert.equal(response.status, 200, await response.clone().text());
  assert.deepEqual(direct.models, [VIDEO_MODEL], JSON.stringify(direct));

  const combo = installModelRecordingMock();
  const comboResponse = await runVideoCombo("ollama-alias-video", `ollama/${VIDEO_MODEL}`);
  assert.equal(comboResponse.status, 200, await comboResponse.clone().text());
  assert.deepEqual(combo.models, [VIDEO_MODEL], JSON.stringify(combo));
});

test("[P2-2] a disabled-only synced video host fails closed on both paths", async () => {
  await createHost("vllm", "disabled video", HOST_B, [tagged(VIDEO_MODEL, "videos")], {
    apiKey: "vllm-off",
    active: false,
  });
  const urls = installUpstreamMock();
  const expected = /No active connection for video provider: vllm/;
  const response = await postVideo(`vllm/${VIDEO_MODEL}`);
  const text = await response.clone().text();
  assert.equal(response.status, 400, text);
  assert.match(text, expected);
  const combo = await runVideoCombo("vllm-disabled-video", `vllm/${VIDEO_MODEL}`);
  const comboText = await combo.clone().text();
  assert.equal(combo.status, 400, comboText);
  assert.match(comboText, expected);
  assert.deepEqual(urls, []);
});

// ── [P2-2] reverse-proxy embeddings dispatch URL ────────────────────────────

test("[P2-2] resolveEmbeddingsUpstreamUrl keeps proxy prefixes and normalizes API suffixes", () => {
  const resolve = (urlSanitize as Record<string, unknown>).resolveEmbeddingsUpstreamUrl;
  assert.equal(typeof resolve, "function", "resolveEmbeddingsUpstreamUrl must be exported");
  const cases: Array<[string, string]> = [
    ["", ""],
    ["   ", ""],
    ["http://localhost:11434", "http://localhost:11434/v1/embeddings"],
    ["http://localhost:11434/", "http://localhost:11434/v1/embeddings"],
    ["http://localhost:11434/api/chat", "http://localhost:11434/v1/embeddings"],
    ["http://localhost:1234/v1/chat/completions", "http://localhost:1234/v1/embeddings"],
    ["http://localhost:1234/V1", "http://localhost:1234/v1/embeddings"],
    ["http://localhost:1234/v1/embeddings", "http://localhost:1234/v1/embeddings"],
    ["https://proxy.example/openai", "https://proxy.example/openai/embeddings"],
    ["https://proxy.example/openai///", "https://proxy.example/openai/embeddings"],
    ["https://proxy.example/openai/embeddings", "https://proxy.example/openai/embeddings"],
    ["https://proxy.example/lmstudio/v1", "https://proxy.example/lmstudio/v1/embeddings"],
    // R12 [P2-6]: suffixes match the path only, never a single-label hostname.
    ["http://embeddings", "http://embeddings/v1/embeddings"],
    ["http://embeddings/", "http://embeddings/v1/embeddings"],
    ["http://embeddings:8080", "http://embeddings:8080/v1/embeddings"],
    ["http://v1", "http://v1/v1/embeddings"],
    ["http://api/chat", "http://api/chat/embeddings"],
    ["http://v1/chat/completions", "http://v1/chat/completions/embeddings"],
  ];
  for (const [input, expected] of cases) {
    assert.equal((resolve as (value: string) => string)(input), expected, JSON.stringify(input));
  }
});

async function embedVia(provider: string, baseUrl: string, syncedId: string, modelStr: string) {
  await resetStorage();
  await createHost(provider, `${provider} host`, baseUrl, [tagged(syncedId, "embeddings")]);
  const urls = installUpstreamMock();
  const response = await embeddingService.createEmbeddingResponse(
    { model: modelStr, input: "hello" },
    {}
  );
  assert.equal(response.status, 200, `${baseUrl} ${modelStr}: ${await response.clone().text()}`);
  return urls;
}

test("[P2-2] synced ollama-local / lm-studio embeddings honor a reverse-proxy prefix", async () => {
  const controls: Array<[string, string, string]> = [
    ["ollama-local", "http://localhost:11434", "http://localhost:11434/v1/embeddings"],
    ["ollama-local", "http://localhost:11434/api/chat", "http://localhost:11434/v1/embeddings"],
    [
      "lm-studio",
      "http://localhost:1234/v1/chat/completions",
      "http://localhost:1234/v1/embeddings",
    ],
    [
      "lm-studio",
      "https://proxy.example/lmstudio/v1",
      "https://proxy.example/lmstudio/v1/embeddings",
    ],
  ];
  for (const [provider, baseUrl, expected] of controls) {
    const [syncedId, modelStr] =
      provider === "ollama-local"
        ? ["nomic-embed-text:latest", "ollama/nomic-embed-text:latest"]
        : ["nomic-embed-text", "lm-studio/nomic-embed-text"];
    assert.deepEqual(await embedVia(provider, baseUrl, syncedId, modelStr), [expected], baseUrl);
  }
  const proxy = "https://proxy.example/openai";
  assert.deepEqual(
    await embedVia(
      "ollama-local",
      proxy,
      "nomic-embed-text:latest",
      "ollama/nomic-embed-text:latest"
    ),
    [`${proxy}/embeddings`],
    "ollama-local proxy prefix"
  );
  assert.deepEqual(
    await embedVia("lm-studio", proxy, "nomic-embed-text", "lm-studio/nomic-embed-text"),
    [`${proxy}/embeddings`],
    "lm-studio proxy prefix"
  );
});

// ── [P2-4] one synced-catalog SQLite scan for bare-model inference ──────────

type Statement = Record<string, unknown>;

/** Count statement executions of the synced-catalog json_each SQL while `fn` runs. */
async function countSyncedScans<T>(fn: () => Promise<T>): Promise<{ result: T; scans: number }> {
  const db = core.getDbInstance() as unknown as { prepare: (sql: string) => Statement };
  const original = db.prepare;
  let scans = 0;
  db.prepare = function (this: unknown, sql: string) {
    const statement = original.call(this, sql) as Statement;
    if (!sql.includes("syncedAvailableModels") || !sql.includes("json_each")) return statement;
    return new Proxy(statement, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target);
        if (typeof value !== "function") return value;
        if (prop !== "all" && prop !== "get" && prop !== "iterate") return value.bind(target);
        return (...args: unknown[]) => {
          scans += 1;
          return value.apply(target, args);
        };
      },
    });
  };
  try {
    return { result: await fn(), scans };
  } finally {
    db.prepare = original;
  }
}

async function createCloudConnection(provider: string) {
  await providersDb.createProviderConnection({
    provider,
    authType: "apikey",
    apiKey: `sk-${provider}-r10`,
    name: `${provider} r10`,
    isActive: true,
    testStatus: "active",
  });
}

async function inferChat(modelId: string) {
  return countSyncedScans(
    async () => (await getModelInfoCore(modelId, null)) as Record<string, unknown>
  );
}

test("[P2-4] an uncataloged bare id resolves by prefix in exactly one synced scan", async () => {
  await createCloudConnection("openai");
  const { result, scans } = await inferChat("gpt-future-99");
  assert.equal(result.provider, "openai", JSON.stringify(result));
  assert.equal(scans, 1, `synced json_each scans: ${scans}`);
});

test("[P2-4] a local embeddings-only id is rejected in exactly one synced scan", async () => {
  await createCloudConnection("gemini");
  await createHost("ollama-local", "embed", "http://127.0.0.1:18434/v1", [
    tagged("gemma-embed-only:latest", "embeddings"),
  ]);
  const { result, scans } = await inferChat("gemma-embed-only");
  assert.equal(result.provider, null, JSON.stringify(result));
  assert.equal(result.errorType, "model_not_found", JSON.stringify(result));
  assert.equal(scans, 1, `synced json_each scans: ${scans}`);
});

test("[P2-4] a local chat id resolves to its Ollama host in exactly one synced scan", async () => {
  await createHost("ollama-local", "chat", "http://127.0.0.1:18434/v1", [
    tagged("gemma-chat-only:latest", "chat"),
  ]);
  const { result, scans } = await inferChat("gemma-chat-only");
  assert.equal(result.provider, "ollama-local", JSON.stringify(result));
  assert.equal(scans, 1, `synced json_each scans: ${scans}`);
});

test("[P2-4] the single-pass surface summary skips retired GitHub Copilot rows", async () => {
  const summarize = (activeSyncedCatalog as Record<string, unknown>)
    .getActiveSyncedModelSurfaceProviders;
  assert.equal(typeof summarize, "function", "getActiveSyncedModelSurfaceProviders exported");
  const connection = (await providersDb.createProviderConnection({
    provider: "github",
    authType: "oauth",
    name: "copilot-retired",
    accessToken: "github-test-token",
    isActive: true,
    testStatus: "active",
  })) as { id: string };
  core
    .getDbInstance()
    .prepare("INSERT INTO key_value (namespace, key, value) VALUES ('syncedAvailableModels', ?, ?)")
    .run(`github:${connection.id}`, JSON.stringify([{ id: "gemini-2.5-pro" }]));
  const run = summarize as (modelId: string) => unknown;
  assert.deepEqual(run("gemini-2.5-pro"), { chatProviders: [], nonChatProviders: [] });
  assert.deepEqual(run(""), { chatProviders: [], nonChatProviders: [] });
});
