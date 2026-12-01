import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// A custom model added on a generic provider (openai/anthropic-compatible) fell back
// to DEFAULT_LIMITS.default (128k) because the ADD form had no way to give the real
// window — the chatCore guard then returned 400 context_length_exceeded (real case:
// qwen-cloud-token-plan/qwen3.8-max, 1M window). POST now writes the override to the
// Feature-5004 `model_context_overrides` table (same path as the #4125 PUT).

const TEST_DATA_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), "omniroute-provider-model-context-add-")
);
process.env.DATA_DIR = TEST_DATA_DIR;

const core = await import("../../src/lib/db/core.ts");
const contextOverrides = await import("../../src/lib/db/modelContextOverrides.ts");
const contextManager = await import("../../open-sse/services/contextManager.ts");
const providerModelsRoute = await import("../../src/app/api/provider-models/route.ts");

async function resetStorage() {
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
  fs.mkdirSync(TEST_DATA_DIR, { recursive: true });
}

test.beforeEach(async () => {
  await resetStorage();
});

test.after(async () => {
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
});

function buildRequest(method: string, body: unknown) {
  return new Request("http://localhost/api/provider-models", {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

test("POST with contextWindowOverride persists a manual override consumed by getTokenLimit", async () => {
  const res = await providerModelsRoute.POST(
    buildRequest("POST", {
      provider: "qwen-cloud-token-plan",
      modelId: "qwen3.8-max",
      modelName: "Qwen 3.8 Max",
      contextWindowOverride: 1_000_000,
    })
  );
  const body = (await res.json()) as {
    model?: { contextWindowOverride?: number; contextWindowOverrideSource?: string };
  };
  assert.equal(res.status, 200);
  assert.equal(body.model?.contextWindowOverride, 1_000_000);
  assert.equal(body.model?.contextWindowOverrideSource, "manual");

  const record = contextOverrides.getModelContextOverrideRecord(
    "qwen-cloud-token-plan",
    "qwen3.8-max"
  );
  assert.ok(record, "override record should exist");
  assert.equal(record!.realContext, 1_000_000);
  assert.equal(record!.source, "manual");

  // getTokenLimit is what the chatCore guard reads; without an override this unknown
  // provider/model falls back to DEFAULT_LIMITS.default (128000) and the guard rejects.
  assert.equal(contextManager.getTokenLimit("qwen-cloud-token-plan", "qwen3.8-max"), 1_000_000);
});

test("POST without contextWindowOverride creates no override (default preserved)", async () => {
  const res = await providerModelsRoute.POST(
    buildRequest("POST", { provider: "qwen-cloud-token-plan", modelId: "plain-model" })
  );
  assert.equal(res.status, 200);
  const body = (await res.json()) as { model?: Record<string, unknown> };
  assert.equal("contextWindowOverride" in (body.model ?? {}), false);
  assert.equal(
    contextOverrides.getModelContextOverrideRecord("qwen-cloud-token-plan", "plain-model"),
    null
  );
  assert.equal(contextManager.getTokenLimit("qwen-cloud-token-plan", "plain-model"), 128000);
});

test("POST on an already-existing model id still applies the override", async () => {
  // addCustomModel returns the existing row without rewriting it; the override must
  // still be applied (the operator re-submitted with the window on purpose).
  await providerModelsRoute.POST(buildRequest("POST", { provider: "p1", modelId: "m1" }));
  const res = await providerModelsRoute.POST(
    buildRequest("POST", { provider: "p1", modelId: "m1", contextWindowOverride: 256_000 })
  );
  assert.equal(res.status, 200);
  const record = contextOverrides.getModelContextOverrideRecord("p1", "m1");
  assert.equal(record?.realContext, 256_000);
});

test("POST rejects a non-positive contextWindowOverride without writing anything", async () => {
  const res = await providerModelsRoute.POST(
    buildRequest("POST", { provider: "p1", modelId: "m-bad", contextWindowOverride: 0 })
  );
  assert.equal(res.status, 400);
  assert.equal(contextOverrides.getModelContextOverrideRecord("p1", "m-bad"), null);
});
