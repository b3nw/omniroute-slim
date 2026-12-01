import assert from "node:assert/strict";
import { after, test } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cache-write-r2-"));
process.env.DATA_DIR = dir;
const { getDbInstance, resetDbInstance } = await import("../../src/lib/db/core.ts");
const { saveCallLog, getCallLogs } = await import("../../src/lib/usage/callLogs.ts");
const { buildCacheHealthResponse } = await import("../../src/lib/usage/cacheHealth.ts");
const { summarizeCacheWrites } = await import("../../src/lib/usage/cacheWriteSummary.ts");
const { computeCostFromPricing } = await import("../../src/lib/usage/costCalculator.ts");
const { getLoggedInputTokens, getPromptCacheCreationTokens } =
  await import("../../src/lib/usage/tokenAccounting.ts");
const { extractUsage, normalizeUsage } = await import("../../open-sse/utils/usageTracking.ts");
const { extractUsageFromResponse } = await import("../../open-sse/handlers/usageExtractor.ts");
const { translateNonStreamingResponse } =
  await import("../../open-sse/handlers/responseTranslator.ts");
const { openaiToClaudeResponse } =
  await import("../../open-sse/translator/response/openai-to-claude.ts");
const { openaiToOpenAIResponsesResponse } =
  await import("../../open-sse/translator/response/openai-responses.ts");
const { createSSEStream } = await import("../../open-sse/utils/stream.ts");
const { FORMATS } = await import("../../open-sse/translator/formats.ts");
const { mergeCacheCreationFields, readCacheWriteUsage } =
  await import("../../open-sse/utils/cacheWriteUsage.ts");

after(() => {
  resetDbInstance();
  fs.rmSync(dir, { recursive: true, force: true });
});

type Usage = Record<string, unknown>;
const tiers = { ephemeral_5m_input_tokens: 30, ephemeral_1h_input_tokens: 70 };
const pricing = { input: 1, output: 2, cache_creation: 1.25 };
const costOptions = { provider: "anthropic", model: "claude-synthetic" };
const tierOnlyChat = {
  prompt_tokens: 110,
  completion_tokens: 2,
  prompt_tokens_details: { cache_creation: tiers },
};
const cost = (usage: unknown) =>
  computeCostFromPricing(pricing, usage as Record<string, number>, costOptions);

async function runSSE(source: string, target: string, events: Usage[]) {
  let completed: unknown;
  const bytes = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
  const upstream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(bytes));
      controller.close();
    },
  });
  const stream = createSSEStream({
    mode: source === target ? "passthrough" : "translate",
    sourceFormat: source,
    targetFormat: target,
    clientResponseFormat: source,
    provider: "openai-compatible-synthetic",
    model: "synthetic-model",
    body: { messages: [{ role: "user", content: "synthetic" }] },
    onComplete(payload) {
      completed = payload.usage;
    },
  });
  await new Response(upstream.pipeThrough(stream)).text();
  return completed as Usage;
}
const chatChunk = (usage: Usage, last = false) => ({
  id: "chatcmpl-synthetic",
  choices: last ? [] : [{ index: 0, delta: { content: "ok" }, finish_reason: null }],
  usage: { prompt_tokens: 110, completion_tokens: 2, ...usage },
});

// P2-1: a sum derived from tier buckets is diagnostic only; spend inputs stay as before.
for (const [name, run] of [
  ["normalizeUsage", () => normalizeUsage(tierOnlyChat)],
  ["Chat JSON extractor", () => extractUsageFromResponse({ usage: tierOnlyChat }, "compatible")],
  ["Chat stream chunk", () => extractUsage({ usage: tierOnlyChat })],
  [
    "Responses JSON extractor",
    () =>
      extractUsageFromResponse(
        { usage: { input_tokens: 110, output_tokens: 2, cache_creation: tiers } },
        "compatible"
      ),
  ],
  [
    "Responses completed event",
    () =>
      extractUsage({
        type: "response.completed",
        response: { usage: { input_tokens: 110, output_tokens: 2, cache_creation: tiers } },
      }),
  ],
] as const) {
  test(`${name}: tier-only receipt keeps derived total out of billing fields`, () => {
    const result = run() as Usage;
    assert.equal(result.cache_creation_input_tokens, undefined);
    assert.equal(getPromptCacheCreationTokens(result), 0);
    assert.ok(Math.abs(cost(result) - 0.000114) < 1e-12);
    assert.ok(Math.abs(cost(normalizeUsage(result)) - 0.000114) < 1e-12);
    assert.deepEqual(readCacheWriteUsage(result), {
      total: 100,
      fiveMinute: 30,
      oneHour: 70,
      unknown: 0,
      status: "reported",
    });
  });
}

test("Claude message_start with tier buckets and no aggregate does not inflate prompt", () => {
  const result = extractUsage({
    type: "message_start",
    message: { usage: { input_tokens: 10, output_tokens: 0, cache_creation: tiers } },
  }) as Usage;
  assert.equal(result.prompt_tokens, 10);
  assert.equal(result.cache_creation_input_tokens, undefined);
  assert.equal(readCacheWriteUsage(result).total, 100);
});

test("an explicit provider aggregate is still preserved next to the tiers", () => {
  const explicit = {
    ...tierOnlyChat,
    prompt_tokens_details: { cache_creation_tokens: 100, cache_creation: tiers },
  };
  for (const result of [
    normalizeUsage(explicit),
    extractUsage({ usage: explicit }),
    extractUsageFromResponse({ usage: explicit }, "compatible"),
  ] as Usage[]) {
    assert.equal(result.cache_creation_input_tokens, 100);
  }
});

test("passthrough stream accounting keeps a tier-only total out of billing", async () => {
  const completed = await runSSE(FORMATS.OPENAI, FORMATS.OPENAI, [
    chatChunk({}),
    chatChunk({ prompt_tokens_details: { cache_creation: tiers } }, true),
  ]);
  assert.equal(completed.cache_creation_input_tokens, undefined);
  assert.equal(getPromptCacheCreationTokens(completed), 0);
  assert.equal(readCacheWriteUsage(completed).total, 100);
});

test("call logs store only a reported aggregate; Cache Health derives tiers", async () => {
  getDbInstance().prepare("DELETE FROM call_logs").run();
  await saveCallLog({
    id: "r2-tier-only",
    status: 200,
    provider: "openai-compatible-synthetic",
    model: "synthetic-model",
    tokens: { prompt_tokens: 110, completion_tokens: 2, cache_creation: tiers },
  });
  const stored = getDbInstance()
    .prepare("SELECT * FROM call_logs WHERE id = ?")
    .get("r2-tier-only") as Usage;
  assert.equal(stored.tokens_cache_creation, null);
  assert.equal(stored.cache_creation_tier_status, "reported");
  const [row] = await getCallLogs({ limit: 1 });
  assert.equal(row.cacheWriteUsage.total, 100);
  const health = buildCacheHealthResponse({ range: "1h" });
  assert.equal(health.cacheWriteTotal, 100);
  assert.equal(health.cacheWrite5mTotal, 30);
  assert.equal(health.cacheWrite1hTotal, 70);
});

// P2-2: an omitted Claude aggregate is not a reported zero.
test("Claude JSON partial tiers without an aggregate persist as partial", async () => {
  const partialTiers = { ephemeral_5m_input_tokens: 30 };
  const body = {
    type: "message",
    usage: { input_tokens: 10, output_tokens: 2, cache_creation: partialTiers },
  };
  const extracted = extractUsageFromResponse(body, "anthropic") as Usage;
  assert.equal(extracted.prompt_tokens, 10);
  assert.equal("cache_creation_input_tokens" in extracted, false);
  assert.deepEqual(readCacheWriteUsage(extracted), {
    total: null,
    fiveMinute: 30,
    oneHour: null,
    unknown: null,
    status: "partial",
  });
  const plain = extractUsageFromResponse(
    { usage: { input_tokens: 10, output_tokens: 2 } },
    "anthropic"
  ) as Usage;
  assert.equal(plain.cache_creation_input_tokens, 0);

  getDbInstance().prepare("DELETE FROM call_logs").run();
  await saveCallLog({
    id: "r2-claude-partial",
    status: 200,
    provider: "anthropic",
    model: "synthetic-model",
    tokens: extracted,
  });
  const [row] = await getCallLogs({ limit: 1 });
  assert.equal(row.cacheWriteUsage.status, "partial");
  assert.equal(row.cacheWriteUsage.total, null);
  assert.equal(buildCacheHealthResponse({ range: "1h" }).cacheWrite5mTotal, 30);
});

// P2-3: cumulative bucket-only snapshots re-derive instead of freezing a derived total.
const bucketSnapshots: Usage[] = [
  { cache_creation: { ephemeral_5m_input_tokens: 30 } },
  { cache_creation: { ephemeral_1h_input_tokens: 70 } },
  { cache_creation: { ephemeral_1h_input_tokens: 90 } },
];
const recomputed = { total: 120, fiveMinute: 30, oneHour: 90, unknown: 0, status: "reported" };

test("merge recomputes 5m + 1h across cumulative bucket-only snapshots", () => {
  let merged: Usage = {};
  const totals: Array<number | null> = [];
  for (const snapshot of bucketSnapshots) {
    merged = mergeCacheCreationFields(merged, snapshot);
    assert.equal(merged.cache_creation_input_tokens, undefined);
    totals.push(readCacheWriteUsage(merged).total);
  }
  assert.deepEqual(totals, [null, 100, 120]);
  assert.deepEqual(readCacheWriteUsage(merged), recomputed);
  // An explicit aggregate is still carried, and still flags a real conflict.
  const explicit = mergeCacheCreationFields(
    { cache_creation_input_tokens: 100, cache_creation: { ephemeral_5m_input_tokens: 30 } },
    { cache_creation: { ephemeral_1h_input_tokens: 90 } }
  );
  assert.equal(readCacheWriteUsage(explicit).status, "inconsistent");
});

test("translators and stream accounting recompute bucket-only snapshots", async () => {
  for (const translate of [openaiToClaudeResponse, openaiToOpenAIResponsesResponse]) {
    const state = { toolCalls: new Map(), usage: undefined as unknown };
    for (const snapshot of bucketSnapshots) {
      const usage = { prompt_tokens: 110, completion_tokens: 2, ...snapshot };
      translate({ choices: [], usage }, state);
    }
    assert.deepEqual(readCacheWriteUsage(state.usage), recomputed);
  }
  const completed = await runSSE(FORMATS.OPENAI, FORMATS.OPENAI, [
    ...bucketSnapshots.slice(0, -1).map((snapshot) => chatChunk(snapshot)),
    chatChunk(bucketSnapshots.at(-1)!, true),
  ]);
  assert.deepEqual(readCacheWriteUsage(completed), recomputed);
});

// P2-4: Claude input_tokens subtracts exactly the aggregate it emits.
const promptSide = (usage: Usage) =>
  Number(usage.input_tokens) +
  Number(usage.cache_read_input_tokens ?? 0) +
  Number(usage.cache_creation_input_tokens ?? 0);
const nestedDetails = { cache_creation_tokens: 100, cache_creation: tiers };
const translatedCases: Array<[string, Usage, number | undefined]> = [
  ["tier-only", tierOnlyChat, undefined],
  ["top-level aggregate", { ...tierOnlyChat, cache_creation_input_tokens: 100 }, 100],
  ["nested aggregate", { ...tierOnlyChat, prompt_tokens_details: nestedDetails }, 100],
];
const chatCompletion = (usage: Usage) => ({
  id: "chatcmpl-synthetic",
  object: "chat.completion",
  model: "synthetic-model",
  choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
  usage,
});

for (const [name, usage, aggregate] of translatedCases) {
  test(`OpenAI to Claude (${name}) never double-counts cache writes`, () => {
    const json = translateNonStreamingResponse(
      chatCompletion(usage),
      FORMATS.OPENAI,
      FORMATS.CLAUDE
    ) as { usage: Usage };
    const state = { toolCalls: new Map(), usage: undefined as unknown };
    openaiToClaudeResponse({ choices: [], usage }, state);
    for (const result of [json.usage, state.usage as Usage]) {
      assert.equal(promptSide(result), 110);
      assert.equal(result.cache_creation_input_tokens, aggregate);
      assert.deepEqual(result.cache_creation, tiers);
      assert.equal(getLoggedInputTokens(result), 110);
    }
  });
}

test("translated Claude stream accounting keeps tier-only input at 110", async () => {
  const completed = await runSSE(FORMATS.CLAUDE, FORMATS.OPENAI, [
    chatChunk({}),
    chatChunk({ prompt_tokens_details: { cache_creation: tiers } }, true),
  ]);
  assert.equal(getLoggedInputTokens(completed), 110);
  assert.equal(getPromptCacheCreationTokens(completed), 0);
  assert.equal(readCacheWriteUsage(completed).total, 100);
});

// P2-5: valid tier buckets are a known lower bound when the aggregate is absent.
test("unpriced cache writes count valid buckets when the aggregate is absent", () => {
  const partial = { cacheCreation: null, cacheCreation5m: 30, cacheCreationTierStatus: "partial" };
  const unpriced = summarizeCacheWrites([partial]);
  assert.equal(unpriced.cacheWrite5mTotal, 30);
  assert.equal(unpriced.cacheWriteUnpricedTotal, 30);
  assert.equal(unpriced.cacheWriteKnownTierCostUsd, null);
  const priced = summarizeCacheWrites([
    { ...partial, cacheWriteCostUsd: 0.0000375, cacheWritePricedTokens: 30 },
  ]);
  assert.equal(priced.cacheWriteUnpricedTotal, 0);
  const tierOnly = summarizeCacheWrites([
    { cacheCreation: null, cacheCreation5m: 30, cacheCreation1h: 70 },
  ]);
  assert.equal(tierOnly.cacheWriteUnpricedTotal, 100);
  const rejected = summarizeCacheWrites([
    { cacheCreation: null, cacheCreation5m: 30, cacheCreationTierStatus: "invalid" },
  ]);
  assert.equal(rejected.cacheWriteUnpricedTotal, 0);
  assert.equal(rejected.cacheWriteInvalidCalls, 1);
});
