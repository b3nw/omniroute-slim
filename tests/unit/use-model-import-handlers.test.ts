/**
 * R8 [P2-6] (Codex Round 7): the dashboard `/models` import sends schema-valid
 * endpoint tags and counts a model as imported only when `POST /api/provider-models`
 * actually persisted it.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const HOOK_PATH = "src/app/(dashboard)/dashboard/providers/[id]/hooks/useModelImportHandlers.ts";

const endpoints = await import("../../src/shared/constants/modelSupportedEndpoints.ts");
const handlers =
  await import("../../src/app/(dashboard)/dashboard/providers/[id]/hooks/useModelImportHandlers.ts");
const { providerModelMutationSchema } =
  await import("../../src/shared/validation/schemas/provider.ts");

type Payload = Record<string, unknown>;
type PersistResult = { ok: boolean; status?: number; error?: string; skipped?: boolean };

function exported<T>(module: object, name: string): T {
  const value = (module as Record<string, unknown>)[name];
  assert.equal(typeof value, "function", `${name} must be exported`);
  return value as T;
}

const SELF_HOSTED_TAGS = [
  "/v1/embeddings",
  "images/generations",
  "/v1/chat/completions",
  "embedding",
];

test("[P2-6] toCanonicalProviderModelEndpoints maps endpoint dialects to schema values", () => {
  const toCanonical = exported<(value: unknown) => string[] | undefined>(
    endpoints,
    "toCanonicalProviderModelEndpoints"
  );
  assert.deepEqual(
    toCanonical([
      ...SELF_HOSTED_TAGS,
      "audio/transcriptions",
      "videos/generations",
      "unknown-junk",
    ]),
    ["embeddings", "images", "chat", "audio-transcriptions", "videos"]
  );
  assert.deepEqual(toCanonical(["audio", "messages", "responses", "reranks", 7]), [
    "audio-speech",
    "audio-transcriptions",
    "chat",
    "rerank",
  ]);
  for (const value of [[], ["unknown-only"], undefined, "embeddings"]) {
    assert.equal(toCanonical(value), undefined, JSON.stringify(value));
  }
});

test("[P2-6] buildProviderModelImportPayload passes providerModelMutationSchema", () => {
  const build = exported<(providerId: string, model: Payload) => Payload>(
    handlers,
    "buildProviderModelImportPayload"
  );
  const payload = build("ollama-local", {
    id: "nomic-embed-text:latest",
    supportedEndpoints: SELF_HOSTED_TAGS,
  });
  assert.deepEqual(payload, {
    provider: "ollama-local",
    modelId: "nomic-embed-text:latest",
    modelName: "nomic-embed-text:latest",
    source: "imported",
    supportedEndpoints: ["embeddings", "images", "chat"],
  });
  const parsed = providerModelMutationSchema.safeParse(payload);
  assert.equal(parsed.success, true, JSON.stringify(parsed.error?.issues));

  const formats: Array<[string, string | undefined]> = [
    ["images", "images-generations"],
    ["videos", "video"],
    ["embedding", "embeddings"],
    ["chat", "chat-completions"],
    ["rerank", "rerank"],
    ["openai-responses", undefined],
    [" ", undefined],
  ];
  for (const [apiFormat, expected] of formats) {
    const formatPayload = build("vllm", { id: "m", name: "M", apiFormat });
    assert.equal(formatPayload.apiFormat, expected, apiFormat);
    assert.equal(providerModelMutationSchema.safeParse(formatPayload).success, true, apiFormat);
  }
});

function persistWith(status: number, body: string, modelAliases: Record<string, string> = {}) {
  const persist = exported<(args: Record<string, unknown>) => Promise<PersistResult>>(
    handlers,
    "persistImportedModel"
  );
  const aliasCalls: unknown[][] = [];
  const posts: Array<{ url: string; body: unknown }> = [];
  const result = persist({
    providerId: "ollama-local",
    providerStorageAlias: "ollama",
    model: { id: "library/nomic-embed-text:latest", supportedEndpoints: SELF_HOSTED_TAGS },
    modelAliases,
    handleSetAlias: async (...args: unknown[]) => {
      aliasCalls.push(args);
    },
    fetchImpl: async (url: string, init: RequestInit) => {
      posts.push({ url, body: JSON.parse(String(init.body)) });
      return new Response(body, { status });
    },
  });
  return { result, aliasCalls, posts };
}

test("[P2-6] persistImportedModel aliases a model only after a successful save", async () => {
  const saved = persistWith(200, JSON.stringify({ ok: true }));
  assert.deepEqual(await saved.result, { ok: true });
  assert.deepEqual(saved.aliasCalls, [
    ["library/nomic-embed-text:latest", "nomic-embed-text:latest", "ollama"],
  ]);
  assert.equal(saved.posts.length, 1);
  assert.equal(saved.posts[0].url, "/api/provider-models");
  assert.equal(providerModelMutationSchema.safeParse(saved.posts[0].body).success, true);

  const aliased = persistWith(200, "{}", { "nomic-embed-text:latest": "ollama/other" });
  assert.deepEqual(await aliased.result, { ok: true });
  assert.deepEqual(aliased.aliasCalls, [], "an existing alias is never overwritten");

  const failures: Array<[number, string]> = [
    [400, JSON.stringify({ error: { message: "Invalid request" } })],
    [500, "upstream exploded"],
  ];
  for (const [status, body] of failures) {
    const failed = persistWith(status, body);
    const result = await failed.result;
    assert.equal(result.ok, false, `${status}: ${JSON.stringify(result)}`);
    assert.equal(result.status, status);
    assert.equal(typeof result.error, "string");
    assert.deepEqual(failed.aliasCalls, [], `${status}: alias must not be set`);
  }
});

test("[#8] persistImportedModel skips the alias for a default-hidden import", async () => {
  const model = { id: "library/nomic-embed-text:latest", isHidden: true };
  const hidden = persistWith(200, JSON.stringify({ model }));
  assert.deepEqual(await hidden.result, { ok: true }, "a hidden save still counts as imported");
  assert.equal(hidden.posts.length, 1);
  assert.deepEqual(hidden.aliasCalls, [], "a hidden import must not get a routable alias");

  const visibleBodies = [
    JSON.stringify({ ok: true }),
    "{}",
    "",
    "not json",
    JSON.stringify({ model: { ...model, isHidden: false } }),
  ];
  for (const body of visibleBodies) {
    const visible = persistWith(200, body);
    assert.deepEqual(await visible.result, { ok: true }, JSON.stringify(body));
    assert.deepEqual(
      visible.aliasCalls,
      [["library/nomic-embed-text:latest", "nomic-embed-text:latest", "ollama"]],
      `${JSON.stringify(body)} still aliases`
    );
  }
});

test("[P2-6] handleImportModels counts only models the save endpoint accepted", () => {
  const source = fs.readFileSync(path.join(process.cwd(), HOOK_PATH), "utf8");
  const start = source.indexOf("const handleImportModels");
  const end = source.indexOf("const handleCompatibleImportWithProgress", start);
  assert.ok(start > 0 && end > start, "handleImportModels must exist");
  const body = source.slice(start, end);
  assert.ok(body.includes("buildImportModelsUrl("), "the handler must keep the URL helper");
  assert.ok(body.includes("persistImportedModel("), "the handler must persist via the helper");
  assert.ok(!body.includes('fetch("/api/provider-models"'), "no unchecked inline save");
  assert.match(body, /if \(!result\.ok\) \{[\s\S]*?continue;[\s\S]*?importedCount \+= 1/);
});

// ── R9 [P2-5] explicit unrecognized endpoint tags never default to chat ─────

test("[P2-5] image edit/variation and audio translation/speech tags map to canonical values", () => {
  const toCanonical = exported<(value: unknown) => string[] | undefined>(
    endpoints,
    "toCanonicalProviderModelEndpoints"
  );
  assert.deepEqual(
    toCanonical(["/v1/images/edits", "/v1/images/variations", "/v1/audio/translations", "speech"]),
    ["images", "audio-transcriptions", "audio-speech"]
  );
});

test("[P2-5] explicit non-canonical tags skip the payload instead of defaulting to chat", () => {
  const build = exported<(providerId: string, model: Payload) => Payload | null>(
    handlers,
    "buildProviderModelImportPayload"
  );
  const untagged = [{ id: "untagged-1" }, { id: "empty-1", supportedEndpoints: [] }];
  for (const model of [...untagged, { id: "blank-1", supportedEndpoints: [" "] }]) {
    const payload = build("vllm", model);
    assert.equal(payload?.modelId, model.id, JSON.stringify(payload));
    assert.equal(providerModelMutationSchema.safeParse(payload).success, true, model.id);
  }
  const retoucher = build("vllm", { id: "retoucher", supportedEndpoints: ["/v1/images/edits"] });
  const parsed = providerModelMutationSchema.safeParse(retoucher);
  assert.deepEqual(parsed.data?.supportedEndpoints, ["images"], JSON.stringify(retoucher));
  for (const tag of ["/v1/moderations", "/v1/realtime"]) {
    assert.equal(build("vllm", { id: "mod-1", supportedEndpoints: [tag] }), null, tag);
  }
});

test("[P2-5] persistImportedModel skips explicit non-chat tags without saving or aliasing", async () => {
  const persist = exported<(args: Record<string, unknown>) => Promise<PersistResult>>(
    handlers,
    "persistImportedModel"
  );
  const run = async (model: Payload) => {
    const calls = { fetches: 0, aliases: 0 };
    const result = await persist({
      providerId: "vllm",
      providerStorageAlias: "vllm",
      model,
      modelAliases: {},
      handleSetAlias: async () => {
        calls.aliases += 1;
      },
      fetchImpl: async () => {
        calls.fetches += 1;
        return new Response("{}", { status: 200 });
      },
    });
    return { result, ...calls };
  };
  for (const model of [{ id: "untagged-1" }, { id: "empty-1", supportedEndpoints: [] }]) {
    assert.deepEqual(await run(model), { result: { ok: true }, fetches: 1, aliases: 1 }, model.id);
  }
  assert.deepEqual(await run({ id: "mod-1", supportedEndpoints: ["/v1/moderations"] }), {
    result: { ok: false, skipped: true },
    fetches: 0,
    aliases: 0,
  });
});

// ── R10 [P3] failed and skipped imports are never reported as "already exists" ──

type Completion = { phase: string; status: string; log: string; error: string };
type Counts = { importedCount: number; failedCount: number; skippedCount: number };

const KNOWN_KEYS = new Set([
  "importSuccessCount",
  "importDoneCount",
  "failedImportModels",
  "noNewModelsAddedExisting",
  "noNewModelsAdded",
]);
const fakeT = Object.assign(
  (key: string, values?: Record<string, unknown>) => `${key}|${JSON.stringify(values ?? {})}`,
  { has: (key: string) => KNOWN_KEYS.has(key) }
);

function complete(counts: Counts): Completion {
  const build = exported<(counts: Counts, t: typeof fakeT) => Completion>(
    handlers,
    "buildImportCompletionUpdate"
  );
  return build(counts, fakeT);
}

const counts = (importedCount: number, failedCount: number, skippedCount: number) => ({
  importedCount,
  failedCount,
  skippedCount,
});

function assertNotExisting(update: Completion, label: string) {
  const text = JSON.stringify(update);
  assert.ok(!text.includes("noNewModelsAdded"), `${label}: ${text}`);
}

test("[P3] buildImportCompletionUpdate distinguishes failed, skipped and existing", () => {
  const failed = complete(counts(0, 2, 0));
  assertNotExisting(failed, "failed");
  assert.equal(failed.phase, "error");
  assert.equal(failed.status, "failedImportModels|{}");
  assert.match(failed.error, /Failed to import 2 model/);
  assert.equal(failed.log, failed.error);

  const skipped = complete(counts(0, 0, 3));
  assertNotExisting(skipped, "skipped");
  assert.equal(skipped.phase, "done");
  assert.equal(skipped.error, "");
  assert.match(skipped.status, /3/);
  assert.match(skipped.status, /skipped|Skipped/);
  assert.equal(skipped.log, skipped.status);

  const mixed = complete(counts(0, 1, 2));
  assertNotExisting(mixed, "mixed");
  assert.equal(mixed.phase, "error");
  assert.match(mixed.error, /Failed to import 1 model/);
  assert.match(mixed.error, /2 skipped/);

  assert.deepEqual(complete(counts(2, 1, 1)), {
    phase: "done",
    status: 'importSuccessCount|{"count":2}',
    log: 'importDoneCount|{"count":2}',
    error: "",
  });
  assert.deepEqual(complete(counts(0, 0, 0)), {
    phase: "done",
    status: "noNewModelsAddedExisting|{}",
    log: "noNewModelsAdded|{}",
    error: "",
  });
});

test("[P3] handleImportModels tracks failed/skipped counts into the completion update", () => {
  const source = fs.readFileSync(path.join(process.cwd(), HOOK_PATH), "utf8");
  const start = source.indexOf("const handleImportModels");
  const body = source.slice(start, source.indexOf("const handleCompatibleImportWithProgress"));
  assert.match(body, /let failedCount = 0;/);
  assert.match(body, /let skippedCount = 0;/);
  assert.match(body, /skippedCount \+= 1/);
  assert.match(body, /failedCount \+= 1/);
  assert.match(
    body,
    /buildImportCompletionUpdate\(\s*\{ importedCount, failedCount, skippedCount \},\s*t\s*\)/
  );
  assert.ok(!body.includes('t("noNewModelsAddedExisting")'), "no inline existing-only status");
});

// ── R11 [P3-1] the import failure/skip messages exist in every Tier 1 locale ──

const TIER1_LOCALES = ["en", "de", "es", "fr", "ja", "pt-BR", "zh-CN"];
const IMPORT_MESSAGE_PLACEHOLDERS: Record<string, string[]> = {
  importModelFailed: ["modelId"],
  importFailedSkippedSummary: ["failedCount", "skippedCount"],
  importFailedSummary: ["failedCount"],
  importSkippedSummary: ["count"],
};

const placeholders = (message: string) =>
  [...message.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort();

test("[P3-1] Tier 1 locales translate the import messages with matching ICU placeholders", () => {
  const read = (locale: string) =>
    JSON.parse(fs.readFileSync(`src/i18n/messages/${locale}.json`, "utf8")) as {
      providers?: Record<string, unknown>;
    };
  const english = read("en").providers ?? {};
  for (const locale of TIER1_LOCALES) {
    const providers = read(locale).providers ?? {};
    for (const [key, expected] of Object.entries(IMPORT_MESSAGE_PLACEHOLDERS)) {
      const message = providers[key];
      const label = `${locale}.providers.${key}`;
      assert.equal(typeof message, "string", `${label} must exist`);
      assert.deepEqual(placeholders(message as string), [...expected].sort(), label);
      assert.ok(!(message as string).startsWith("__MISSING__"), label);
      if (locale !== "en") assert.notEqual(message, english[key], `${label} is untranslated`);
    }
  }
});
