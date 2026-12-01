import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// A combo that pins `dimensions` asks every target for that size, so the family guard must
// compare the effective size against each model's supported output sizes, not its registry
// default. Same model through two providers (Gemini direct and OpenRouter both default to
// 3072 and accept any size up to it) is the motivating case. Fixed-size models (no
// `supportsVariableDimensions`) ignore the override, so only their exact default size matches.
process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "omniroute-embed-combo-pinned-"));

const { detectEmbeddingDimensionConflict, getEmbeddingModelEntry } =
  await import("../../open-sse/config/embeddingRegistry.ts");
const { findEmbeddingComboDimensionConflict } =
  await import("../../src/lib/embeddings/familyGuard.ts");
const { createCombo } = await import("../../src/lib/db/combos.ts");
const { resetDbInstance } = await import("../../src/lib/db/core.ts");
const { createEmbeddingResponse } = await import("../../src/lib/embeddings/service.ts");

test.after(() => {
  resetDbInstance();
});

const SAME_MODEL = ["gemini/gemini-embedding-001", "openrouter/google/gemini-embedding-001"];
// mistral-embed has a fixed 1024-dimension output.
const WITH_FIXED_1024 = ["gemini/gemini-embedding-001", "mistral/mistral-embed"];
// text-embedding-3-small accepts sizes only up to its 1536 default.
const WITH_MAX_1536 = ["gemini/gemini-embedding-001", "openai/text-embedding-3-small"];

test("the registry records default and maximum sizes for Gemini Embedding 001", () => {
  const direct = getEmbeddingModelEntry("gemini/gemini-embedding-001");
  assert.equal(direct?.dimensions, 3072, "matches the upstream endpoint default");
  assert.equal(direct?.maxDimensions, 3072);
  const viaOpenRouter = getEmbeddingModelEntry("openrouter/google/gemini-embedding-001");
  assert.equal(viaOpenRouter?.dimensions, direct?.dimensions, "same default on both providers");
  assert.equal(viaOpenRouter?.maxDimensions, 3072);
  assert.equal(getEmbeddingModelEntry("mistral/mistral-embed")?.maxDimensions, undefined);
  assert.equal(getEmbeddingModelEntry("mystery/whatever"), undefined);
});

test("the registry marks variable-size models and leaves fixed-size models unmarked", () => {
  for (const model of [
    "gemini/gemini-embedding-001",
    "gemini/gemini-embedding-2",
    "gemini/gemini-embedding-2-preview",
    "openrouter/google/gemini-embedding-001",
    "openrouter/google/gemini-embedding-2",
    "openrouter/google/gemini-embedding-2-preview",
    "openrouter/openai/text-embedding-3-small",
    "openrouter/openai/text-embedding-3-large",
    "openai/text-embedding-3-small",
    "openai/text-embedding-3-large",
    "vercel-ai-gateway/text-embedding-3-small",
    "vercel-ai-gateway/text-embedding-3-large",
    "nanogpt/text-embedding-3-small",
    "nanogpt/text-embedding-3-large",
  ]) {
    assert.equal(getEmbeddingModelEntry(model)?.supportsVariableDimensions, true, model);
  }
  for (const model of [
    "mistral/mistral-embed",
    "openai/text-embedding-ada-002",
    "nebius/Qwen/Qwen3-Embedding-8B",
  ]) {
    const entry = getEmbeddingModelEntry(model);
    assert.ok(entry, model);
    assert.equal(entry.supportsVariableDimensions, undefined, model);
    assert.equal(entry.supportsTruncation, undefined, model);
  }
});

test("detectEmbeddingDimensionConflict accepts the same model on both providers without a pinned size", () => {
  const res = detectEmbeddingDimensionConflict(SAME_MODEL);
  assert.equal(res.conflict, false);
  assert.deepEqual(res.distinct, [3072]);
});

test("detectEmbeddingDimensionConflict flags incompatible registry defaults without a pinned size", () => {
  const res = detectEmbeddingDimensionConflict(WITH_FIXED_1024);
  assert.equal(res.conflict, true);
  assert.deepEqual(res.distinct, [1024, 3072]);
});

for (const pinned of [768, 1536, 3072]) {
  test(`detectEmbeddingDimensionConflict accepts ${pinned} — both targets can output it`, () => {
    const res = detectEmbeddingDimensionConflict(SAME_MODEL, pinned);
    assert.equal(res.conflict, false);
    assert.deepEqual(res.distinct, [pinned]);
  });
}

test("detectEmbeddingDimensionConflict falls back to the shared default when a pin exceeds every maximum", () => {
  const res = detectEmbeddingDimensionConflict(SAME_MODEL, 4096);
  assert.equal(res.conflict, false);
  assert.deepEqual(res.distinct, [3072]);
});

test("detectEmbeddingDimensionConflict flags a pinned size above one target's maximum", () => {
  const res = detectEmbeddingDimensionConflict(WITH_MAX_1536, 3072);
  assert.equal(res.conflict, true);
  assert.deepEqual(res.distinct, [1536, 3072]);
  for (const pinned of [768, 1536]) {
    assert.equal(detectEmbeddingDimensionConflict(WITH_MAX_1536, pinned).conflict, false);
  }
});

test("detectEmbeddingDimensionConflict checks every pin against a fixed-size target", () => {
  assert.deepEqual(detectEmbeddingDimensionConflict(WITH_FIXED_1024, 1024), {
    conflict: false,
    dimensions: { "gemini/gemini-embedding-001": 1024, "mistral/mistral-embed": 1024 },
    distinct: [1024],
  });
  for (const pinned of [768, 1536, 3072]) {
    const res = detectEmbeddingDimensionConflict(WITH_FIXED_1024, pinned);
    assert.equal(res.conflict, true, `pinned=${pinned}`);
    assert.equal(res.dimensions["mistral/mistral-embed"], 1024, "Mistral stays at 1024");
  }
});

test("detectEmbeddingDimensionConflict flags a pinned size one target cannot reach", () => {
  const res = detectEmbeddingDimensionConflict(WITH_FIXED_1024, 1536);
  assert.equal(res.conflict, true);
  assert.deepEqual(res.distinct, [1024, 1536]);
  // Both can return 1024 (Gemini truncates down to it), so that pin is consistent.
  assert.deepEqual(detectEmbeddingDimensionConflict(WITH_FIXED_1024, 1024).distinct, [1024]);
});

test("detectEmbeddingDimensionConflict flags a reduction a fixed-size target cannot make", () => {
  // Gemini honours 768 but mistral-embed keeps returning 1024.
  const res = detectEmbeddingDimensionConflict(WITH_FIXED_1024, 768);
  assert.equal(res.conflict, true);
  assert.deepEqual(res.distinct, [768, 1024]);
  assert.equal(res.dimensions["mistral/mistral-embed"], 1024);

  assert.deepEqual(detectEmbeddingDimensionConflict(WITH_FIXED_1024, 512).distinct, [512, 1024]);
  // ada-002 is fixed at 1536 even though its text-embedding-3 siblings are not.
  const ada = detectEmbeddingDimensionConflict(
    ["openai/text-embedding-3-small", "openai/text-embedding-ada-002"],
    512
  );
  assert.equal(ada.conflict, true);
  assert.deepEqual(ada.distinct, [512, 1536]);
});

test("detectEmbeddingDimensionConflict accepts a pin equal to a fixed-size target's size", () => {
  const res = detectEmbeddingDimensionConflict(WITH_FIXED_1024, 1024);
  assert.equal(res.conflict, false);
  assert.deepEqual(res.distinct, [1024]);
});

test("detectEmbeddingDimensionConflict ignores unknown models when a size is pinned", () => {
  const res = detectEmbeddingDimensionConflict(
    ["gemini/gemini-embedding-001", "mystery/whatever", "localembed/my-model"],
    768
  );
  assert.equal(res.conflict, false);
  assert.deepEqual(res.distinct, [768]);
  assert.deepEqual(Object.keys(res.dimensions), ["gemini/gemini-embedding-001"]);
  assert.equal(
    detectEmbeddingDimensionConflict(["mistral/mistral-embed", "mystery/whatever"], 768).conflict,
    false
  );
});

test("findEmbeddingComboDimensionConflict applies the pinned size to fixed-size targets", () => {
  const combo = {
    name: "guard-pinned-fixed",
    models: WITH_FIXED_1024.map((model) => ({ model })),
  };
  const reduced = findEmbeddingComboDimensionConflict(combo, [combo], 768);
  assert.equal(reduced.conflict, true);
  assert.deepEqual(reduced.distinct, [768, 1024]);

  const exact = findEmbeddingComboDimensionConflict(combo, [combo], 1024);
  assert.equal(exact.conflict, false);
  assert.deepEqual(exact.distinct, [1024]);

  const sameModel = { name: "guard-pinned-same", models: SAME_MODEL.map((model) => ({ model })) };
  for (const pinned of [768, 1536, 3072]) {
    assert.equal(
      findEmbeddingComboDimensionConflict(sameModel, [sameModel], pinned).conflict,
      false,
      `pinned=${pinned}`
    );
  }
  assert.equal(findEmbeddingComboDimensionConflict(sameModel, [sameModel], 4096).conflict, false);
  assert.equal(findEmbeddingComboDimensionConflict(sameModel, [sameModel]).conflict, false);
});

test("detectEmbeddingDimensionConflict ignores an invalid pinned size", () => {
  for (const invalid of [0, Number.NaN]) {
    assert.deepEqual(detectEmbeddingDimensionConflict(SAME_MODEL, invalid).distinct, [3072]);
    assert.deepEqual(detectEmbeddingDimensionConflict(WITH_FIXED_1024, invalid).distinct, [
      1024, 3072,
    ]);
  }
});

async function embedBody(model: string, dimensions?: number) {
  const res = await createEmbeddingResponse({
    model,
    input: "hello world",
    ...(dimensions !== undefined ? { dimensions } : {}),
  });
  return { status: res.status, body: JSON.stringify(await res.json()) };
}

for (const pinned of [768, 1536, 3072]) {
  test(`createEmbeddingResponse lets a combo pinned to ${pinned} pass the guard`, async () => {
    await createCombo({
      name: `pinned-embeds-combo-${pinned}`,
      strategy: "priority",
      dimensions: String(pinned),
      models: SAME_MODEL,
    });
    const { body } = await embedBody(`pinned-embeds-combo-${pinned}`);
    assert.doesNotMatch(body, /incompatible vector dimensions/);
    // Past the guard, dispatch reaches the first target (no credentials in this DATA_DIR).
    assert.match(body, /No credentials for embedding provider/);
  });
}

test("createEmbeddingResponse lets a combo pinned above both maximums fall back to the shared default", async () => {
  await createCombo({
    name: "pinned-embeds-combo-4096",
    strategy: "priority",
    dimensions: "4096",
    models: SAME_MODEL,
  });
  const { body } = await embedBody("pinned-embeds-combo-4096");
  assert.doesNotMatch(body, /incompatible vector dimensions/);
  assert.match(body, /No credentials for embedding provider/);
});

test("createEmbeddingResponse rejects a combo pinned above one target's maximum", async () => {
  await createCombo({
    name: "pinned-embeds-combo-max-1536",
    strategy: "priority",
    dimensions: "3072",
    models: WITH_MAX_1536,
  });
  const { status, body } = await embedBody("pinned-embeds-combo-max-1536");
  assert.equal(status, 400);
  assert.match(body, /incompatible vector dimensions \(1536, 3072\)/);
});

test("createEmbeddingResponse rejects a pinned size a fixed-size target cannot reach", async () => {
  await createCombo({
    name: "pinned-embeds-combo-fixed-1024",
    strategy: "priority",
    dimensions: "1536",
    models: WITH_FIXED_1024,
  });
  const { status, body } = await embedBody("pinned-embeds-combo-fixed-1024");
  assert.equal(status, 400);
  assert.match(body, /incompatible vector dimensions/);
});

test("createEmbeddingResponse rejects a pinned reduction a fixed-size target cannot make", async () => {
  await createCombo({
    name: "pinned-embeds-combo-fixed-768",
    strategy: "priority",
    dimensions: "768",
    models: WITH_FIXED_1024,
  });
  const { status, body } = await embedBody("pinned-embeds-combo-fixed-768");
  assert.equal(status, 400);
  assert.match(body, /incompatible vector dimensions \(768, 1024\)/);
});

test("createEmbeddingResponse passes a pin equal to the fixed-size target's size", async () => {
  await createCombo({
    name: "pinned-embeds-combo-fixed-exact",
    strategy: "priority",
    dimensions: "1024",
    models: WITH_FIXED_1024,
  });
  const { body } = await embedBody("pinned-embeds-combo-fixed-exact");
  assert.doesNotMatch(body, /incompatible vector dimensions/);
  assert.match(body, /No credentials for embedding provider/);
});

test("createEmbeddingResponse accepts an unpinned Gemini direct + OpenRouter combo", async () => {
  await createCombo({
    name: "client-pinned-embeds-combo",
    strategy: "priority",
    models: SAME_MODEL,
  });
  // No combo pin and no client size: both targets default to 3072.
  const unpinned = await embedBody("client-pinned-embeds-combo");
  assert.doesNotMatch(unpinned.body, /incompatible vector dimensions/);
  assert.match(unpinned.body, /No credentials for embedding provider/);

  for (const dimensions of [768, 1536, 3072, 4096]) {
    const pinned = await embedBody("client-pinned-embeds-combo", dimensions);
    assert.doesNotMatch(pinned.body, /incompatible vector dimensions/, `dimensions=${dimensions}`);
    assert.match(pinned.body, /No credentials for embedding provider/, `dimensions=${dimensions}`);
  }
});

test("createEmbeddingResponse honours the client's dimensions on an unpinned fixed-size combo", async () => {
  await createCombo({
    name: "client-pinned-embeds-combo-fixed",
    strategy: "priority",
    models: WITH_FIXED_1024,
  });
  const unpinned = await embedBody("client-pinned-embeds-combo-fixed");
  assert.equal(unpinned.status, 400);
  assert.match(unpinned.body, /incompatible vector dimensions \(1024, 3072\)/);

  const exact = await embedBody("client-pinned-embeds-combo-fixed", 1024);
  assert.doesNotMatch(exact.body, /incompatible vector dimensions/);
  assert.match(exact.body, /No credentials for embedding provider/);

  for (const dimensions of [768, 1536]) {
    const pinned = await embedBody("client-pinned-embeds-combo-fixed", dimensions);
    assert.equal(pinned.status, 400, `dimensions=${dimensions}`);
    assert.match(pinned.body, /incompatible vector dimensions/, `dimensions=${dimensions}`);
  }
});
