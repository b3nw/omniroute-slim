import assert from "node:assert/strict";
import test from "node:test";
import { FREE_MODEL_BUDGETS } from "../../open-sse/config/freeModelCatalog.ts";
import { isFreeModel, selectModelsForImport } from "../../src/shared/utils/freeModels.ts";

const inCatalog = (provider: string, id: string) =>
  FREE_MODEL_BUDGETS.some((row) => row.provider === provider && row.modelId === id);

// Official notices checked 2026-10-28, not inferred from missing /models entries:
// https://ollama.com/library/deepseek-v4-flash (retired 2026-08-27)
// https://ollama.com/library/glm-5.1 (retired 2026-09-25)
// https://cloud.tencent.com/document/product/1729/131925 (retired 2026-06-22)
// https://docs.ainative.studio/docs/api/models/ retires the nous-coder alias.
// https://docs.ainative.studio/docs/api/chat-completions/ assigns R1 to Enterprise.
const retiredOffers = [
  ["ollama-cloud", "deepseek-v4-flash"],
  ["ollama-cloud", "glm-5.1"],
  ["tencent", "hunyuan-pro"],
  ["ainative", "nous-coder"],
  ["ainative", "deepseek-r1"],
] as const;

for (const [provider, id] of retiredOffers) {
  test(`#17028 retired ${provider}/${id} grants no static free access`, () => {
    const model = { id };
    assert.equal(inCatalog(provider, id), false);
    assert.equal(isFreeModel(provider, model), false);
    assert.deepEqual(selectModelsForImport(provider, [model], true), {
      models: [],
      freeFilterEmpty: true,
    });
    assert.deepEqual(selectModelsForImport(provider, [model], false), {
      models: [model],
      freeFilterEmpty: false,
    });
  });
}

// Official Ollama PAYG sources checked 2026-10-27/28 name these exact API IDs.
// gemma4:31b is bound by https://ollama.com/library/gemma4:31b-cloud.
// This removes a static grant; it does not infer a legacy account's entitlement.
const pricedCloudIds = [
  "deepseek-v4-pro",
  "kimi-k2.6",
  "minimax-m2.7",
  "nemotron-3-super",
  "gemma4:31b",
];

for (const id of pricedCloudIds) {
  test(`#17028 Ollama ${id} needs live free evidence, not a static grant`, () => {
    const model = { id };
    assert.equal(inCatalog("ollama-cloud", id), false);
    assert.equal(isFreeModel("ollama-cloud", model), false);
    assert.deepEqual(selectModelsForImport("ollama-cloud", [model], true).models, []);
    assert.deepEqual(selectModelsForImport("ollama-cloud", [model], false), {
      models: [model],
      freeFilterEmpty: false,
    });
    // Account-specific affirmative evidence remains usable; contradictory prices still veto it.
    assert.equal(isFreeModel("ollama-cloud", { id, isFree: true }), true);
    assert.equal(
      isFreeModel("ollama-cloud", { id, isFree: true, pricing: { input: 1 } } as never),
      false
    );
  });
}

test("#17028 Requesty NVIDIA trial retains its published training and use restrictions", () => {
  const row = FREE_MODEL_BUDGETS.find(
    (model) => model.provider === "requesty" && model.modelId === "nvidia/nemotron-3-nano-30b-a3b"
  );
  assert.ok(row);
  assert.equal(row.trainsOnPrompts, true);
  assert.equal(row.tos, "caution");
});

test("Slim keeps OpenCode free offers: its executor fingerprints the OpenCode client", () => {
  // Upstream #18320 drops opencode-zen free rows because the offers require the
  // OpenCode client. Slim's OpencodeExecutor synthesizes that client identity
  // (open-sse/utils/opencodeHeaders.ts), so the offers stay reachable and catalogued.
  assert.equal(inCatalog("opencode-zen", "opencode/big-pickle"), true);
  assert.equal(isFreeModel("opencode-zen", { id: "opencode/big-pickle" }), true);
  assert.equal(isFreeModel("opencode", { id: "big-pickle" }), true);
});
