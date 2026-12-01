/**
 * Provider model endpoint policy.
 *
 * Upstream `/models` responses often omit endpoint/modality metadata. In that
 * case, specialty models can otherwise be imported as chat models simply
 * because "chat" is OmniRoute's historical default. Keep the exceptional
 * provider knowledge here so discovery, import, and catalog projection agree.
 */

import { isDecisionsOnlyModel } from "../config/decisionsProviders.ts";

export type ModelEndpointKind = "chat" | "image" | "video" | "non-chat" | "unknown";

export type ModelEndpointDecision = {
  kind: ModelEndpointKind;
  chatSelectable: boolean;
  reason: "explicit-endpoints" | "provider-policy" | "unclassified";
};

type EndpointAwareModel = {
  id: string;
  supportedEndpoints?: readonly string[];
};

/**
 * Normalized endpoint tag dialects (`/v1/...` prefix stripped, lowercase). Single
 * source of truth: `src/shared/constants/modelSupportedEndpoints.ts` builds its
 * canonical import aliases from these lists, so policy and import never drift.
 */
export const CHAT_ENDPOINT_DIALECTS = [
  "chat",
  "chat-completions",
  "chat/completions",
  "messages",
  "responses",
] as const;
export const EMBEDDING_ENDPOINT_DIALECTS = ["embedding", "embeddings"] as const;
export const RERANK_ENDPOINT_DIALECTS = ["rerank", "reranks"] as const;
export const IMAGE_ENDPOINT_DIALECTS = [
  "image",
  "images",
  "images/generations",
  "images-generations",
  "images/edits",
  "images/variations",
  "image/edits",
  "image/variations",
] as const;
export const VIDEO_ENDPOINT_DIALECTS = ["video", "videos", "videos/generations"] as const;
export const AUDIO_SPEECH_ENDPOINT_DIALECTS = ["speech", "audio-speech", "audio/speech"] as const;
export const AUDIO_TRANSCRIPTION_ENDPOINT_DIALECTS = [
  "transcriptions",
  "translations",
  "audio-transcriptions",
  "audio/transcriptions",
  "audio-translations",
  "audio/translations",
] as const;
/** Typed-decision models (System One / native Decisions, #39): never chat. */
export const DECISIONS_ENDPOINT_DIALECTS = ["decisions", "systemone"] as const;

const CHAT_ENDPOINTS = new Set<string>(CHAT_ENDPOINT_DIALECTS);
const EMBEDDING_ENDPOINTS = new Set<string>(EMBEDDING_ENDPOINT_DIALECTS);
const RERANK_ENDPOINTS = new Set<string>(RERANK_ENDPOINT_DIALECTS);
const IMAGE_ENDPOINTS = new Set<string>(IMAGE_ENDPOINT_DIALECTS);
// Dispatch surfaces split the image dialects: generation vs edit/variation (bare
// `image`/`images` serve both). Classification above still treats every one as "image".
const IMAGE_GENERATION_ENDPOINTS = new Set<string>([
  "image",
  "images",
  "images/generations",
  "images-generations",
]);
const IMAGE_EDIT_ENDPOINTS = new Set<string>([
  "image",
  "images",
  "images/edits",
  "images/variations",
  "image/edits",
  "image/variations",
]);
const VIDEO_ENDPOINTS = new Set<string>(VIDEO_ENDPOINT_DIALECTS);
const AUDIO_SPEECH_ENDPOINTS = new Set<string>(AUDIO_SPEECH_ENDPOINT_DIALECTS);
const AUDIO_TRANSCRIPTION_ENDPOINTS = new Set<string>([
  ...AUDIO_TRANSCRIPTION_ENDPOINT_DIALECTS,
  "audio",
]);

/** `/v1/Images/Edits` -> `images/edits`: the dialect key every endpoint set uses. */
export function normalizeEndpointTag(endpoint: string): string {
  return endpoint.trim().toLowerCase().replace(/^\/+/, "").replace(/^v1\//, "");
}

const normalizeEndpoint = normalizeEndpointTag;

export function isChatEndpoint(endpoint: string): boolean {
  return CHAT_ENDPOINTS.has(normalizeEndpoint(endpoint));
}

function classifyExplicitEndpoints(
  supportedEndpoints: readonly string[] | undefined
): ModelEndpointDecision | null {
  if (!supportedEndpoints?.length) return null;

  const endpoints = supportedEndpoints.map(normalizeEndpoint).filter(Boolean);
  if (endpoints.some((endpoint) => CHAT_ENDPOINTS.has(endpoint))) {
    return { kind: "chat", chatSelectable: true, reason: "explicit-endpoints" };
  }
  if (endpoints.some((endpoint) => IMAGE_ENDPOINTS.has(endpoint))) {
    return { kind: "image", chatSelectable: false, reason: "explicit-endpoints" };
  }
  if (endpoints.some((endpoint) => VIDEO_ENDPOINTS.has(endpoint))) {
    return { kind: "video", chatSelectable: false, reason: "explicit-endpoints" };
  }
  return { kind: "non-chat", chatSelectable: false, reason: "explicit-endpoints" };
}

function normalizeOpenAiModelId(modelId: string): string {
  return modelId.startsWith("openai/") ? modelId.slice("openai/".length) : modelId;
}

function classifyOpenAiModel(modelId: string): ModelEndpointDecision | null {
  const normalized = normalizeOpenAiModelId(modelId).toLowerCase();
  if (
    normalized.startsWith("gpt-image-") ||
    normalized.startsWith("dall-e-") ||
    normalized === "chatgpt-image-latest"
  ) {
    return { kind: "image", chatSelectable: false, reason: "provider-policy" };
  }
  if (normalized.startsWith("sora-")) {
    return { kind: "video", chatSelectable: false, reason: "provider-policy" };
  }
  return null;
}

export function getModelEndpointDecision(
  provider: string | null | undefined,
  modelId: string,
  supportedEndpoints?: readonly string[]
): ModelEndpointDecision {
  const explicit = classifyExplicitEndpoints(supportedEndpoints);
  // Decisions-only providers (TypeSafe Jev, #14498) and Gemini Decision 1 (#20079) are
  // never chat models, including when a stored row carries the synthetic ["chat"] default.
  if (isDecisionsOnlyModel(provider, modelId)) {
    return { kind: "non-chat", chatSelectable: false, reason: "provider-policy" };
  }
  if (provider?.trim().toLowerCase() === "openai") {
    const openAiDecision = classifyOpenAiModel(modelId);
    if (openAiDecision) {
      // Old imported rows were persisted with `["chat"]` as a synthetic default
      // even when upstream `/models` supplied no endpoint metadata. Do not let
      // that default reclassify a known specialty model. A genuinely
      // multi-endpoint model can opt in by explicitly naming both its specialty
      // endpoint and a chat/Responses endpoint.
      const normalizedEndpoints = supportedEndpoints?.map(normalizeEndpoint) ?? [];
      const hasSpecialtyEndpoint =
        openAiDecision.kind === "image"
          ? normalizedEndpoints.some((endpoint) => IMAGE_ENDPOINTS.has(endpoint))
          : normalizedEndpoints.some((endpoint) => VIDEO_ENDPOINTS.has(endpoint));
      if (explicit?.chatSelectable && hasSpecialtyEndpoint) return explicit;
      return openAiDecision;
    }
  }

  if (explicit) return explicit;
  return { kind: "unknown", chatSelectable: true, reason: "unclassified" };
}

export function isChatSelectableModel(
  provider: string | null | undefined,
  model: EndpointAwareModel
): boolean {
  return getModelEndpointDecision(provider, model.id, model.supportedEndpoints).chatSelectable;
}

export function filterChatSelectableModels<T extends EndpointAwareModel>(
  provider: string | null | undefined,
  models: readonly T[]
): T[] {
  return models.filter((model) => isChatSelectableModel(provider, model));
}

/**
 * Request surface a model is selected for (chat, /v1/embeddings,
 * /v1/images/generations + upscale, /v1/images/edits + variations,
 * /v1/videos/generations).
 */
export type ModelSurface = "chat" | "embeddings" | "images" | "image-edits" | "videos";

const SURFACE_ENDPOINTS: Record<Exclude<ModelSurface, "chat">, ReadonlySet<string>> = {
  embeddings: EMBEDDING_ENDPOINTS,
  images: IMAGE_GENERATION_ENDPOINTS,
  "image-edits": IMAGE_EDIT_ENDPOINTS,
  videos: VIDEO_ENDPOINTS,
};

/**
 * Can this model serve the given surface? An untagged (legacy #11089) entry
 * carries no endpoint metadata and stays compatible with every non-chat surface;
 * "chat" still honors provider-policy exclusions (e.g. untagged OpenAI image/video).
 */
export function isModelSupportedOnSurface(
  provider: string | null | undefined,
  model: EndpointAwareModel,
  surface: ModelSurface
): boolean {
  if (surface === "chat") return isChatSelectableModel(provider, model);
  if (!model.supportedEndpoints?.length) return true;
  const accepted = SURFACE_ENDPOINTS[surface];
  return model.supportedEndpoints.some((endpoint) => accepted.has(normalizeEndpoint(endpoint)));
}

const RESPONSES_ENDPOINTS = new Set(["responses"]);
const MUSIC_ENDPOINTS = new Set(["music", "music/generations"]);
const DECISIONS_ENDPOINTS = new Set<string>(DECISIONS_ENDPOINT_DIALECTS);

export type ModelTestEndpointClassification = {
  hasAudioTranscription: boolean;
  hasRerank: boolean;
  hasEmbedding: boolean;
  hasResponses: boolean;
  hasChat: boolean;
  /** An image/video/music/speech generation endpoint with no chat endpoint beside it. */
  hasNonChatGeneration: boolean;
  /** A typed-decision endpoint (System One / native Decisions) — never probed as chat. */
  hasDecisions: boolean;
};

/** Endpoint flags for the dashboard model test, in any persisted tag dialect (`/v1/...`). */
export function classifyModelTestEndpoints(
  supportedEndpoints: readonly unknown[] | undefined
): ModelTestEndpointClassification {
  const endpoints = (Array.isArray(supportedEndpoints) ? supportedEndpoints : [])
    .filter((endpoint): endpoint is string => typeof endpoint === "string")
    .map(normalizeEndpoint)
    .filter(Boolean);
  const has = (accepted: ReadonlySet<string>) => endpoints.some((e) => accepted.has(e));
  const hasChat = has(CHAT_ENDPOINTS);
  const hasGeneration =
    has(IMAGE_ENDPOINTS) ||
    has(VIDEO_ENDPOINTS) ||
    has(MUSIC_ENDPOINTS) ||
    has(AUDIO_SPEECH_ENDPOINTS);
  return {
    hasAudioTranscription: has(AUDIO_TRANSCRIPTION_ENDPOINTS),
    hasRerank: has(RERANK_ENDPOINTS),
    hasEmbedding: has(EMBEDDING_ENDPOINTS),
    hasResponses: has(RESPONSES_ENDPOINTS),
    hasChat,
    hasNonChatGeneration: !hasChat && hasGeneration,
    hasDecisions: has(DECISIONS_ENDPOINTS),
  };
}
