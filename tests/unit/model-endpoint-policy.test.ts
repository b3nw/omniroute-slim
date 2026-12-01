import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-endpoint-policy-"));

const policy = await import("../../open-sse/services/modelEndpointPolicy.ts");
const { detectTestKind } = await import("../../src/lib/api/modelTestRunner.ts");
const {
  filterChatSelectableModels,
  getModelEndpointDecision,
  isChatSelectableModel,
  isModelSupportedOnSurface,
} = policy;

function isChatEndpoint(endpoint: string): boolean {
  const fn = (policy as Record<string, unknown>).isChatEndpoint;
  assert.equal(typeof fn, "function", "isChatEndpoint must be exported");
  return (fn as (value: string) => boolean)(endpoint);
}

test("OpenAI image models are not chat-selectable without upstream endpoint metadata", () => {
  for (const modelId of [
    "gpt-image-2",
    "gpt-image-1.5",
    "gpt-image-1-mini",
    "dall-e-3",
    "chatgpt-image-latest",
  ]) {
    assert.deepEqual(getModelEndpointDecision("openai", modelId), {
      kind: "image",
      chatSelectable: false,
      reason: "provider-policy",
    });
  }
});

test("OpenAI video models are not chat-selectable without upstream endpoint metadata", () => {
  assert.deepEqual(getModelEndpointDecision("openai", "sora-2-pro"), {
    kind: "video",
    chatSelectable: false,
    reason: "provider-policy",
  });
});

test("provider policy is scoped and does not classify another provider by model name", () => {
  assert.equal(
    isChatSelectableModel("custom-provider", { id: "gpt-image-shaped-chat-model" }),
    true
  );
});

test("explicit chat capability wins for a multi-endpoint model", () => {
  assert.equal(
    isChatSelectableModel("openai", {
      id: "gpt-image-shaped-multimodal-model",
      supportedEndpoints: ["/v1/images/generations", "/v1/responses"],
    }),
    true
  );
});

test("a synthetic chat default does not override a known OpenAI specialty model", () => {
  assert.equal(
    isChatSelectableModel("openai", {
      id: "sora-2",
      supportedEndpoints: ["chat"],
    }),
    false
  );
});

test("explicit non-chat endpoints are excluded even when the model ID is unknown", () => {
  assert.equal(
    isChatSelectableModel("openai-compatible", {
      id: "vendor-specialty-model",
      supportedEndpoints: ["videos/generations"],
    }),
    false
  );
});

test("chat import filtering keeps ordinary OpenAI models only", () => {
  assert.deepEqual(
    filterChatSelectableModels("openai", [
      { id: "gpt-5.6" },
      { id: "gpt-image-2" },
      { id: "sora-2" },
    ]).map((model) => model.id),
    ["gpt-5.6"]
  );
});

test("isChatEndpoint recognizes every chat dialect and rejects specialty endpoints", () => {
  for (const endpoint of [
    "chat",
    "CHAT",
    "/v1/chat/completions",
    "chat-completions",
    "messages",
    "/v1/responses",
  ]) {
    assert.equal(isChatEndpoint(endpoint), true, endpoint);
  }
  for (const endpoint of ["embeddings", "images", "videos", ""]) {
    assert.equal(isChatEndpoint(endpoint), false, endpoint);
  }
});

test("the chat surface honors provider policy for untagged OpenAI specialty models", () => {
  for (const id of ["gpt-image-1", "gpt-image-2", "dall-e-3", "sora-2"]) {
    assert.equal(isModelSupportedOnSurface("openai", { id }, "chat"), false, id);
  }
  assert.equal(isModelSupportedOnSurface("openai", { id: "gpt-5.6" }, "chat"), true);
  assert.equal(isModelSupportedOnSurface("openai", { id: "gpt-image-1" }, "images"), true);
});

test("an untagged legacy entry stays compatible with every surface", () => {
  for (const surface of ["chat", "embeddings", "images"] as const) {
    assert.equal(
      isModelSupportedOnSurface("ollama-local", { id: "legacy-model" }, surface),
      true,
      surface
    );
  }
});

test("[P2-6] a persisted images-generations tag classifies as an image endpoint", () => {
  assert.deepEqual(getModelEndpointDecision("ollama-local", "flux", ["images-generations"]), {
    kind: "image",
    chatSelectable: false,
    reason: "explicit-endpoints",
  });
  const flux = { id: "flux", supportedEndpoints: ["images-generations"] };
  assert.equal(isModelSupportedOnSurface("ollama-local", flux, "images"), true);
  assert.equal(isModelSupportedOnSurface("ollama-local", flux, "chat"), false);
  assert.equal(isModelSupportedOnSurface("ollama-local", flux, "embeddings"), false);
  const optIn = { id: "gpt-image-2", supportedEndpoints: ["images-generations", "responses"] };
  assert.equal(isChatSelectableModel("openai", optIn), true);
});

test("[P2-5] classifyModelTestEndpoints normalizes endpoint dialects", () => {
  const classify = (policy as Record<string, unknown>).classifyModelTestEndpoints;
  assert.equal(typeof classify, "function", "classifyModelTestEndpoints must be exported");
  const flags = classify as (endpoints: readonly unknown[] | undefined) => Record<string, boolean>;
  const none = {
    hasAudioTranscription: false,
    hasRerank: false,
    hasEmbedding: false,
    hasResponses: false,
    hasChat: false,
    hasNonChatGeneration: false,
    hasDecisions: false,
  };
  assert.deepEqual(flags(undefined), none);
  assert.deepEqual(flags([42, "", " /V1/Embeddings "]), { ...none, hasEmbedding: true });
  assert.deepEqual(flags(["/v1/chat/completions", "images"]), { ...none, hasChat: true });
  assert.deepEqual(flags(["music/generations"]), { ...none, hasNonChatGeneration: true });
  // #39: typed-decision tags (System One / native Decisions) are flagged, never chat.
  assert.deepEqual(flags(["/v1/decisions"]), { ...none, hasDecisions: true });
  assert.deepEqual(flags(["systemone"]), { ...none, hasDecisions: true });
});

test("[P2-5] detectTestKind classifies opaque synced ids by normalized endpoints", () => {
  const kind = (supportedEndpoints: string[]) =>
    detectTestKind("vendor/opaque-model-x", { supportedEndpoints });
  for (const tags of [["/v1/embeddings"], ["embedding"]]) {
    assert.equal(kind(tags).isEmbedding, true, JSON.stringify(tags));
  }
  const generation = [
    ["images/generations"],
    ["/v1/images/generations"],
    ["image"],
    ["videos/generations"],
  ];
  for (const tags of generation) {
    assert.equal(kind(tags).isNonChatGeneration, true, JSON.stringify(tags));
  }
  for (const tags of [
    ["/v1/chat/completions", "images"],
    ["messages", "images"],
  ]) {
    assert.equal(kind(tags).isNonChatGeneration, false, JSON.stringify(tags));
  }
  assert.equal(kind(["/v1/responses"]).isResponses, true);
  assert.equal(kind(["/v1/audio/transcriptions"]).isAudioTranscription, true);
  assert.equal(kind(["/v1/rerank"]).isRerank, true);
});

// ── R10 [P2-3] one endpoint-dialect source for policy and canonical import tags ─

type Flags = Record<string, boolean>;
const classifyTags = (tags: string[]) =>
  (policy.classifyModelTestEndpoints as (endpoints: readonly unknown[]) => Flags)(tags);

test("[P2-3] image edit/variation and audio speech tags are non-chat generation", () => {
  for (const tags of [["/v1/images/edits"], ["/v1/images/variations"], ["image/edits"]]) {
    assert.equal(classifyTags(tags).hasNonChatGeneration, true, JSON.stringify(tags));
  }
  for (const tags of [["/v1/audio/speech"], ["speech"], ["audio-speech"]]) {
    assert.equal(classifyTags(tags).hasNonChatGeneration, true, JSON.stringify(tags));
  }
  assert.equal(classifyTags(["/v1/images/edits", "chat"]).hasNonChatGeneration, false);
  const transcription = [
    ["/v1/audio/translations"],
    ["audio-translations"],
    ["transcriptions"],
    ["translations"],
    ["/v1/audio/transcriptions"],
  ];
  for (const tags of transcription) {
    assert.equal(classifyTags(tags).hasAudioTranscription, true, JSON.stringify(tags));
  }
});

test("[P2-3] edit/variation dialects serve image-edits (not images); videos its dialects", () => {
  const isSupported = isModelSupportedOnSurface as (
    provider: string,
    model: { id: string; supportedEndpoints?: string[] },
    surface: string
  ) => boolean;
  const retoucher = (tag: string) => ({ id: "retoucher", supportedEndpoints: [tag] });
  for (const tag of [
    "/v1/images/edits",
    "/v1/images/variations",
    "image/edits",
    "image/variations",
  ]) {
    assert.equal(isSupported("ollama-local", retoucher(tag), "images"), false, tag);
    assert.equal(isSupported("ollama-local", retoucher(tag), "image-edits"), true, tag);
    assert.equal(isSupported("ollama-local", retoucher(tag), "chat"), false, tag);
    assert.equal(classifyTags([tag]).hasNonChatGeneration, true, tag);
  }
  for (const tag of ["/v1/images/generations", "images-generations"]) {
    assert.equal(isSupported("ollama-local", retoucher(tag), "images"), true, tag);
    assert.equal(isSupported("ollama-local", retoucher(tag), "image-edits"), false, tag);
  }
  const wan = { id: "wan2.1-t2v", supportedEndpoints: ["/v1/videos/generations"] };
  assert.equal(isSupported("vllm", wan, "videos"), true);
  assert.equal(isSupported("vllm", wan, "chat"), false);
  assert.equal(isSupported("vllm", wan, "images"), false);
  assert.equal(isSupported("vllm", { id: "legacy" }, "videos"), true, "untagged legacy entry");
});

test("[P2-3] detectTestKind never probes edit/variation/translation models as chat", () => {
  const kind = (tags: string[]) =>
    detectTestKind("ollama-local/retoucher", { id: "retoucher", supportedEndpoints: tags });
  assert.equal(kind(["/v1/images/edits"]).isNonChatGeneration, true);
  assert.equal(kind(["/v1/images/variations"]).isNonChatGeneration, true);
  assert.equal(kind(["/v1/audio/translations"]).isAudioTranscription, true);
});

test("[P2-3] modelEndpointPolicy agrees with every CANONICAL_ENDPOINT_ALIASES mapping", async () => {
  const endpoints = await import("../../src/shared/constants/modelSupportedEndpoints.ts");
  const aliases = (endpoints as Record<string, unknown>).CANONICAL_ENDPOINT_ALIASES;
  assert.equal(typeof aliases, "object", "CANONICAL_ENDPOINT_ALIASES must be exported");
  const entries = Object.entries(aliases as Record<string, readonly string[]>);
  assert.ok(entries.length >= 25, `alias count ${entries.length}`);
  const isSupported = isModelSupportedOnSurface as (
    provider: string,
    model: { id: string; supportedEndpoints?: string[] },
    surface: string
  ) => boolean;
  // Every canonical "images" tag serves generation OR edit/variation (bare image/images: both).
  const isEditTag = (tag: string) => /(?:edits|variations)$/.test(tag);
  const isGenericImageTag = (tag: string) => tag === "image" || tag === "images";
  for (const [tag, canonical] of entries) {
    const model = { id: "parity-model", supportedEndpoints: [tag] };
    const flags = classifyTags([tag]);
    const label = `${tag} -> ${canonical.join(",")}`;
    const image = canonical.includes("images");
    assert.equal(isChatEndpoint(tag), canonical.includes("chat"), label);
    assert.equal(flags.hasChat, canonical.includes("chat"), label);
    assert.equal(flags.hasEmbedding, canonical.includes("embeddings"), label);
    assert.equal(flags.hasRerank, canonical.includes("rerank"), label);
    for (const surface of ["embeddings", "videos"]) {
      assert.equal(isSupported("vllm", model, surface), canonical.includes(surface), label);
    }
    const generation = image && (!isEditTag(tag) || isGenericImageTag(tag));
    const edit = image && (isEditTag(tag) || isGenericImageTag(tag));
    assert.equal(isSupported("vllm", model, "images"), generation, `${label} on images`);
    assert.equal(isSupported("vllm", model, "image-edits"), edit, `${label} on image-edits`);
    assert.equal(isSupported("vllm", model, "chat"), canonical.includes("chat"), label);
    if (canonical.includes("audio-transcriptions")) {
      assert.equal(flags.hasAudioTranscription, true, label);
    } else if (canonical.includes("audio-speech")) {
      assert.equal(flags.hasNonChatGeneration, true, label);
    }
    if (canonical.includes("images") || canonical.includes("videos")) {
      assert.equal(flags.hasNonChatGeneration, true, label);
    }
  }
});
