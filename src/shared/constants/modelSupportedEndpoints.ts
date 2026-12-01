import {
  AUDIO_SPEECH_ENDPOINT_DIALECTS,
  AUDIO_TRANSCRIPTION_ENDPOINT_DIALECTS,
  CHAT_ENDPOINT_DIALECTS,
  DECISIONS_ENDPOINT_DIALECTS,
  EMBEDDING_ENDPOINT_DIALECTS,
  IMAGE_ENDPOINT_DIALECTS,
  RERANK_ENDPOINT_DIALECTS,
  VIDEO_ENDPOINT_DIALECTS,
  normalizeEndpointTag,
} from "@omniroute/open-sse/services/modelEndpointPolicy.ts";

export const MODEL_SUPPORTED_ENDPOINT_VALUES = [
  "chat",
  "embeddings",
  "rerank",
  "images",
  "videos",
  "audio-speech",
  "audio-transcriptions",
  "images-generations",
  // Typed-decision models (TypeSafe Jev, OpenRouter decisions, …) — POST /v1/systemone or
  // POST /v1/decisions. Not chat-capable; see classifyModelSupportedEndpoints.
  "decisions",
  // Persisted legacy values remain valid input and normalize on write/edit.
  "video",
  "audio",
] as const;

export type ModelSupportedEndpoint = (typeof MODEL_SUPPORTED_ENDPOINT_VALUES)[number];

export function normalizeModelSupportedEndpoints(endpoints: readonly string[]): string[] {
  const normalized: string[] = [];
  const add = (endpoint: string) => {
    if (!normalized.includes(endpoint)) normalized.push(endpoint);
  };

  for (const endpoint of endpoints) {
    if (endpoint === "video") {
      add("videos");
    } else if (endpoint === "audio") {
      add("audio-speech");
      add("audio-transcriptions");
    } else {
      add(endpoint);
    }
  }
  return normalized;
}

const CANONICAL_DIALECT_GROUPS: ReadonlyArray<
  [readonly string[], readonly ModelSupportedEndpoint[]]
> = [
  [CHAT_ENDPOINT_DIALECTS, ["chat"]],
  [EMBEDDING_ENDPOINT_DIALECTS, ["embeddings"]],
  [RERANK_ENDPOINT_DIALECTS, ["rerank"]],
  [IMAGE_ENDPOINT_DIALECTS, ["images"]],
  [VIDEO_ENDPOINT_DIALECTS, ["videos"]],
  [AUDIO_SPEECH_ENDPOINT_DIALECTS, ["audio-speech"]],
  [AUDIO_TRANSCRIPTION_ENDPOINT_DIALECTS, ["audio-transcriptions"]],
  [["audio"], ["audio-speech", "audio-transcriptions"]],
  [DECISIONS_ENDPOINT_DIALECTS, ["decisions"]],
];

/** Normalized dialect tag -> canonical values, built from modelEndpointPolicy's dialect lists. */
export const CANONICAL_ENDPOINT_ALIASES: Readonly<
  Record<string, readonly ModelSupportedEndpoint[]>
> = Object.fromEntries(
  CANONICAL_DIALECT_GROUPS.flatMap(([dialects, canonical]) =>
    dialects.map((dialect) => [dialect, canonical] as const)
  )
);

/** Did discovery send at least one non-blank endpoint tag (recognized or not)? */
export function hasExplicitEndpointList(endpoints: unknown): boolean {
  return (
    Array.isArray(endpoints) &&
    endpoints.some((endpoint) => typeof endpoint === "string" && endpoint.trim().length > 0)
  );
}

/**
 * Map discovered endpoint tags in any dialect (`/v1/embeddings`, `images/generations`,
 * `messages`) to the canonical values `providerModelMutationSchema` accepts.
 * Unrecognized tags are dropped; returns undefined when nothing canonical remains.
 */
export function toCanonicalProviderModelEndpoints(
  endpoints: unknown
): ModelSupportedEndpoint[] | undefined {
  if (!Array.isArray(endpoints)) return undefined;
  const canonical = new Set<ModelSupportedEndpoint>();
  for (const raw of endpoints) {
    if (typeof raw !== "string") continue;
    const key = normalizeEndpointTag(raw);
    const mapped = Object.hasOwn(CANONICAL_ENDPOINT_ALIASES, key)
      ? CANONICAL_ENDPOINT_ALIASES[key]
      : [];
    for (const endpoint of mapped) canonical.add(endpoint);
  }
  return canonical.size > 0 ? [...canonical] : undefined;
}

export function classifyModelSupportedEndpoints(endpoints: readonly string[]): {
  type?: "embedding" | "rerank" | "image" | "video" | "audio" | "decisions";
  subtype?: "speech" | "transcription";
} {
  // System One / native decisions are their own kind, not a chat-adjacent text format: the
  // request is {state|input, questions} and the response is typed answers (#13987). A row
  // that also names a chat endpoint keeps its chat classification.
  if (endpoints.includes("decisions") && !endpoints.includes("chat")) return { type: "decisions" };
  if (endpoints.includes("embeddings")) return { type: "embedding" };
  if (endpoints.includes("rerank")) return { type: "rerank" };
  if (endpoints.includes("images")) return { type: "image" };
  if (endpoints.includes("videos") || endpoints.includes("video")) return { type: "video" };

  const supportsSpeech = endpoints.includes("audio-speech");
  const supportsTranscription =
    endpoints.includes("audio-transcriptions") || endpoints.includes("audio");
  if (!supportsSpeech && !supportsTranscription) return {};
  if (supportsSpeech && !supportsTranscription) return { type: "audio", subtype: "speech" };
  if (supportsTranscription && !supportsSpeech) {
    return { type: "audio", subtype: "transcription" };
  }
  return { type: "audio" };
}
