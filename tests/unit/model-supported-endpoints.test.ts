import assert from "node:assert/strict";
import test from "node:test";

import {
  classifyModelSupportedEndpoints,
  MODEL_SUPPORTED_ENDPOINT_VALUES,
  normalizeModelSupportedEndpoints,
} from "../../src/shared/constants/modelSupportedEndpoints.ts";

test("normalizes legacy video and audio metadata to operation-specific endpoint ids", () => {
  assert.deepEqual(normalizeModelSupportedEndpoints(["chat", "video", "audio"]), [
    "chat",
    "videos",
    "audio-speech",
    "audio-transcriptions",
  ]);
});

test("deduplicates canonical endpoint ids while preserving order", () => {
  assert.deepEqual(
    normalizeModelSupportedEndpoints([
      "videos",
      "video",
      "audio-speech",
      "audio",
      "audio-transcriptions",
    ]),
    ["videos", "audio-speech", "audio-transcriptions"]
  );
});

test("exports operation-specific values accepted by model metadata", () => {
  assert.ok(MODEL_SUPPORTED_ENDPOINT_VALUES.includes("videos"));
  assert.ok(MODEL_SUPPORTED_ENDPOINT_VALUES.includes("audio-speech"));
  assert.ok(MODEL_SUPPORTED_ENDPOINT_VALUES.includes("audio-transcriptions"));
});

test("preserves endpoint ids introduced by external discovery", () => {
  assert.deepEqual(normalizeModelSupportedEndpoints(["responses", "video"]), [
    "responses",
    "videos",
  ]);
});

test("classifies operation-specific media endpoints for the model catalog", () => {
  assert.deepEqual(classifyModelSupportedEndpoints(["videos"]), { type: "video" });
  assert.deepEqual(classifyModelSupportedEndpoints(["audio-speech"]), {
    type: "audio",
    subtype: "speech",
  });
  assert.deepEqual(classifyModelSupportedEndpoints(["audio-transcriptions"]), {
    type: "audio",
    subtype: "transcription",
  });
  assert.deepEqual(classifyModelSupportedEndpoints(["audio-speech", "audio-transcriptions"]), {
    type: "audio",
  });
});

// ─── decisions (System One / native Decisions, #13987 / #39) ───────────────────────────

test("classifies decisions-only models as the decisions model kind", () => {
  assert.deepEqual(classifyModelSupportedEndpoints(["decisions"]), { type: "decisions" });
  // A row that also names a chat endpoint keeps its chat classification.
  assert.deepEqual(classifyModelSupportedEndpoints(["chat", "decisions"]), {});
});

test("accepts decisions in model metadata and maps its dialects to the canonical value", async () => {
  assert.ok(MODEL_SUPPORTED_ENDPOINT_VALUES.includes("decisions"));
  assert.deepEqual(normalizeModelSupportedEndpoints(["decisions"]), ["decisions"]);
  const { toCanonicalProviderModelEndpoints } =
    await import("../../src/shared/constants/modelSupportedEndpoints.ts");
  assert.deepEqual(toCanonicalProviderModelEndpoints(["/v1/decisions"]), ["decisions"]);
  assert.deepEqual(toCanonicalProviderModelEndpoints(["systemone"]), ["decisions"]);

  const { providerModelMutationSchema } =
    await import("../../src/shared/validation/schemas/provider.ts");
  const parsed = providerModelMutationSchema.safeParse({
    provider: "typesafe",
    modelId: "jev-latest",
    supportedEndpoints: ["decisions"],
  });
  assert.equal(parsed.success, true);
  assert.deepEqual(parsed.success && parsed.data.supportedEndpoints, ["decisions"]);
});
