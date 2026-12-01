// Grok Build's cli-chat-proxy accepts grok-4.7-build-fast (Grok 4.7 on the faster
// lane Grok Build uses) and grok-code-fast-1, but the static grok-cli list never
// carried them, so they were missing from the catalog and the model pickers even
// though `passthroughModels` already dispatched them when typed by hand.
import test from "node:test";
import assert from "node:assert/strict";

const { grok_cliProvider } =
  await import("../../open-sse/config/providers/registry/grok-cli/index.ts");
const { getModelTargetFormat } = await import("../../open-sse/config/providerModels.ts");
const { getResolvedModelCapabilities } = await import("../../src/lib/modelCapabilities.ts");
const { GrokCliExecutor } = await import("@omniroute/open-sse/executors/grok-cli");
const { PROVIDER_MODELS_CONFIG } =
  await import("../../src/app/api/providers/[id]/models/discovery/providerModelsConfig.ts");

type GrokModel = (typeof grok_cliProvider.models)[number];

// Slim's static grok-cli list does not carry grok-4.7 itself, so the Grok 4.7
// window, efforts and unsupported params are pinned here instead of mirrored.
const GROK_47_CONTEXT_LENGTH = 500000;
const GROK_47_EFFORTS = ["low", "medium", "high", "xhigh"];
const GROK_UNSUPPORTED_PARAMS = ["presencePenalty", "frequencyPenalty", "logprobs", "topLogprobs"];

function findModel(id: string): GrokModel {
  const entry = grok_cliProvider.models.find((model: GrokModel) => model.id === id);
  assert.ok(entry, `grok-cli registry must list ${id}`);
  return entry;
}

const ids = grok_cliProvider.models.map((model: GrokModel) => model.id);

test("grok-cli lists grok-4.7-build-fast and grok-code-fast-1", () => {
  assert.ok(ids.includes("grok-4.7-build-fast"));
  assert.ok(ids.includes("grok-code-fast-1"));
});

test("grok-cli static list has no duplicate ids", () => {
  assert.equal(new Set(ids).size, ids.length);
});

test("grok-4.7-build-fast carries grok-4.7's window, efforts and wire format", () => {
  const fast = findModel("grok-4.7-build-fast");
  assert.equal(fast.contextLength, GROK_47_CONTEXT_LENGTH);
  assert.equal(fast.supportsReasoning, true);
  assert.deepEqual(fast.supportedThinkingEfforts, GROK_47_EFFORTS);
  assert.equal(fast.toolCalling, true);
  assert.equal(fast.targetFormat, "openai-responses");
  assert.deepEqual(fast.unsupportedParams, GROK_UNSUPPORTED_PARAMS);
  assert.deepEqual(fast.unsupportedParams, findModel("grok-4.6").unsupportedParams);
});

test("grok-4.7-build-fast resolves the Grok 4.7 context window", () => {
  const caps = getResolvedModelCapabilities({
    provider: "grok-cli",
    model: "grok-4.7-build-fast",
  });
  assert.equal(caps.contextWindow, GROK_47_CONTEXT_LENGTH);
});

test("unprobed vision stays undeclared on the new ids", () => {
  assert.notEqual(findModel("grok-4.7-build-fast").supportsVision, true);
  assert.notEqual(findModel("grok-code-fast-1").supportsVision, true);
});

test("grok-code-fast-1 goes over the Responses wire format with tool calling", () => {
  const code = findModel("grok-code-fast-1");
  assert.equal(code.toolCalling, true);
  assert.equal(code.targetFormat, "openai-responses");
  assert.equal(getModelTargetFormat("gc", "grok-code-fast-1"), "openai-responses");
});

// The advertised efforts must survive GrokCliExecutor dispatch, not just sit in
// the static registry.
function dispatchReasoning(model: string, reasoning: Record<string, unknown>): unknown {
  const out = new GrokCliExecutor().transformRequest(
    model,
    { model, input: [], reasoning },
    false,
    {} as never
  ) as Record<string, unknown>;
  return out.reasoning;
}

test("grok-4.7-build-fast forwards every advertised effort, including xhigh", () => {
  for (const effort of GROK_47_EFFORTS) {
    assert.deepEqual(dispatchReasoning("grok-4.7-build-fast", { effort }), { effort });
  }
});

test("grok-4.7-build-fast maps a max request to its xhigh ceiling", () => {
  assert.deepEqual(dispatchReasoning("grok-4.7-build-fast", { effort: "max" }), {
    effort: "xhigh",
  });
});

test("grok-code-fast-1 and grok-4.5 still strip xhigh (no declared xhigh tier)", () => {
  assert.equal(dispatchReasoning("grok-code-fast-1", { effort: "xhigh" }), undefined);
  assert.equal(dispatchReasoning("grok-4.5", { effort: "xhigh" }), undefined);
  assert.deepEqual(dispatchReasoning("grok-code-fast-1", { effort: "high" }), { effort: "high" });
});

// Live /models discovery must keep the registry-declared xhigh tier, whether
// upstream lists it explicitly or only flags reasoning support.
test("grok-cli live discovery keeps declared xhigh on grok-4.7-build-fast only", () => {
  const parsed = PROVIDER_MODELS_CONFIG["grok-cli"].parseResponse({
    models: [
      {
        id: "grok-4.7-build-fast",
        api_backend: "responses",
        supportsReasoningEffort: true,
        reasoningEfforts: ["low", "medium", "high", "xhigh"],
      },
      { id: "grok-4.7-build-fast", api_backend: "responses", supportsReasoningEffort: true },
      {
        id: "grok-4.5",
        api_backend: "responses",
        supportsReasoningEffort: true,
        reasoningEfforts: ["low", "medium", "high", "xhigh"],
      },
      { id: "grok-4.5", api_backend: "responses", supportsReasoningEffort: true },
    ],
  });

  assert.deepEqual(parsed[0].supportedThinkingEfforts, GROK_47_EFFORTS);
  assert.deepEqual(parsed[1].supportedThinkingEfforts, GROK_47_EFFORTS);
  assert.deepEqual(parsed[2].supportedThinkingEfforts, ["low", "medium", "high"]);
  assert.deepEqual(parsed[3].supportedThinkingEfforts, ["low", "medium", "high"]);
});
