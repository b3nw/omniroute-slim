/**
 * Static image/video/audio registry models surfaced in the Combo Builder must
 * honour the GLOBAL model-hide flag (`setModelIsHidden(provider, model, true)`).
 * Slim has no per-modality visibility storage, so the builder relies solely on
 * the two-argument `getModelIsHidden(providerId, modelId)` check. This test
 * drives the real builder against a fresh DB and locks that hiding one static
 * media model drops only that model — not the provider's other media options —
 * and that un-hiding restores it.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-combo-media-hide-"));
process.env.DATA_DIR = TEST_DATA_DIR;

const core = await import("../../src/lib/db/core.ts");
const providersDb = await import("../../src/lib/db/providers.ts");
const modelsDb = await import("../../src/lib/db/models.ts");
const { getComboBuilderOptions } = await import("../../src/lib/combos/builderOptions.ts");

test.after(() => {
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

async function getXaiModels() {
  const payload = await getComboBuilderOptions();
  const xai = payload.providers.find(
    (provider) => provider.providerId === "xai" && provider.connectionCount > 0
  );
  assert.ok(xai, "configured 'xai' provider must appear in the combo builder");
  return xai.models;
}

test("globally hidden static media model is dropped from combo builder options", async () => {
  await providersDb.createProviderConnection({
    provider: "xai",
    authType: "apikey",
    name: "xAI media hide test connection",
    apiKey: "xai-key-combo-media",
    isActive: true,
    testStatus: "active",
  });

  // (a) Before any hide: static video + image options are exposed.
  const before = await getXaiModels();
  const video = before.find((model) => model.id === "grok-imagine-video");
  const image = before.find((model) => model.id === "grok-imagine-image");
  const imageQuality = before.find((model) => model.id === "grok-imagine-image-quality");
  assert.ok(video, "grok-imagine-video must be listed before hiding");
  assert.deepEqual(video.supportedEndpoints, ["videos"]);
  assert.ok(image, "grok-imagine-image must be listed before hiding");
  assert.deepEqual(image.supportedEndpoints, ["images"]);
  assert.ok(imageQuality, "grok-imagine-image-quality must be listed before hiding");
  assert.deepEqual(imageQuality.supportedEndpoints, ["images"]);

  // (b) Global hide drops only the hidden video model; image models remain.
  modelsDb.setModelIsHidden("xai", "grok-imagine-video", true);
  const hidden = await getXaiModels();
  assert.equal(
    hidden.find((model) => model.id === "grok-imagine-video"),
    undefined,
    "globally hidden grok-imagine-video must not be offered by the combo builder"
  );
  const imageAfterHide = hidden.find((model) => model.id === "grok-imagine-image");
  const imageQualityAfterHide = hidden.find((model) => model.id === "grok-imagine-image-quality");
  assert.ok(imageAfterHide, "grok-imagine-image must remain when only the video model is hidden");
  assert.deepEqual(imageAfterHide.supportedEndpoints, ["images"]);
  assert.ok(
    imageQualityAfterHide,
    "grok-imagine-image-quality must remain when only the video model is hidden"
  );
  assert.deepEqual(imageQualityAfterHide.supportedEndpoints, ["images"]);

  // (c) Un-hiding restores the video model.
  modelsDb.setModelIsHidden("xai", "grok-imagine-video", false);
  const restored = await getXaiModels();
  const videoRestored = restored.find((model) => model.id === "grok-imagine-video");
  assert.ok(videoRestored, "grok-imagine-video must reappear after un-hiding");
  assert.deepEqual(videoRestored.supportedEndpoints, ["videos"]);
});
