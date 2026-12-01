import { hasUnsafeModelIdSyntax } from "../utils/modelIdSafety.ts";

/**
 * Embedding Provider Registry
 *
 * Defines providers that support the /v1/embeddings endpoint.
 * All providers use the OpenAI-compatible format.
 *
 * API keys are stored in the same provider credentials system,
 * keyed by provider ID (e.g. "nebius", "openai").
 */

export type EmbeddingModality = "text" | "image" | "audio" | "video" | "document";
export type StructuredEmbeddingProtocol = "jina-v1" | "gemini-embed-content";

export interface EmbeddingModel {
  id: string;
  name: string;
  /** Default output vector size (what the model returns when no `dimensions` is requested). */
  dimensions?: number;
  /**
   * Largest output size the model can return when a `dimensions` override is requested
   * (Gemini `outputDimensionality`, Matryoshka truncation). Defaults to `dimensions`.
   */
  maxDimensions?: number;
  /** Discrete output sizes the model accepts, when only specific values are valid. */
  supportedDimensions?: number[];
  /**
   * The model honours a requested `dimensions` override anywhere in
   * [`minDimensions`, `maxDimensions`]. Models without this (or `supportsTruncation`)
   * are treated as fixed-size: they only ever return their default `dimensions`.
   */
  supportsVariableDimensions?: boolean;
  /** The model supports Matryoshka-style truncation to a smaller requested size. */
  supportsTruncation?: boolean;
  /** Smallest output size accepted by a variable-size model. Defaults to 1. */
  minDimensions?: number;
  /** Structured input modalities explicitly supported by this registry model. */
  modalities?: EmbeddingModality[];
  /**
   * Model-level default request parameters injected into the upstream body when
   * the client did not already supply them. Used for asymmetric embedding models
   * that require a mandatory parameter — e.g. NVIDIA NIM `nv-embedqa-*` models
   * reject requests without `input_type` ("query" | "passage"). See issue #1378.
   */
  defaultParams?: Record<string, unknown>;
}

export interface EmbeddingProvider {
  id: string;
  baseUrl: string;
  authType: string;
  authHeader: string;
  models: EmbeddingModel[];
  /** Provider-native serializer required for canonical structured input. */
  structuredInputProtocol?: StructuredEmbeddingProtocol;
  /**
   * Credential field holding the bearer token, read from the credentials and then
   * from `providerSpecificData` before `apiKey`/`accessToken`. GitHub Copilot
   * rejects the raw OAuth token on its embeddings endpoint and needs the
   * exchange-derived `copilotToken` instead.
   */
  tokenField?: "copilotToken";
  /** Upstream identity headers sent with every request (the Copilot IDE headers). */
  identityHeaders?: "github-copilot";
  /** Wrap a bare string `input` into a one-element array (Copilot answers 400 on a string). */
  requiresArrayInput?: boolean;
}

export interface EmbeddingProviderNodeRow {
  id?: string;
  prefix: string;
  name: string;
  baseUrl: string;
  apiType?: string;
}

/**
 * Build a dynamic EmbeddingProvider from a local provider_node.
 * Only used for local providers (localhost) — caller must filter by hostname.
 */
export function buildDynamicEmbeddingProvider(node: EmbeddingProviderNodeRow): EmbeddingProvider {
  if (!node.prefix || !node.baseUrl) {
    throw new Error(`Invalid provider_node: missing prefix or baseUrl`);
  }
  if (node.prefix.includes("/") || node.prefix.includes(" ")) {
    throw new Error(`Invalid provider_node prefix "${node.prefix}": must not contain / or spaces`);
  }
  const baseUrl = node.baseUrl.replace(/\/+$/, "");
  return {
    id: node.prefix,
    baseUrl: `${baseUrl}/embeddings`,
    authType: "none",
    authHeader: "none",
    models: [],
  };
}

export const EMBEDDING_PROVIDERS: Record<string, EmbeddingProvider> = {
  cohere: {
    id: "cohere",
    baseUrl: "https://api.cohere.com/v2/embed",
    authType: "apikey",
    authHeader: "bearer",
    models: [
      { id: "embed-v4.0", name: "Embed v4.0" },
      { id: "embed-multilingual-v3.0", name: "Embed Multilingual v3.0" },
      { id: "embed-multilingual-v3.0-images", name: "Embed Multilingual v3.0 Image" },
      { id: "embed-multilingual-light-v3.0", name: "Embed Multilingual Light v3.0" },
      { id: "embed-multilingual-light-v3.0-images", name: "Embed Multilingual Light v3.0 Image" },
    ],
  },

  nebius: {
    id: "nebius",
    baseUrl: "https://api.tokenfactory.nebius.com/v1/embeddings",
    authType: "apikey",
    authHeader: "bearer",
    models: [{ id: "Qwen/Qwen3-Embedding-8B", name: "Qwen3 Embedding 8B", dimensions: 4096 }],
  },

  openai: {
    id: "openai",
    baseUrl: "https://api.openai.com/v1/embeddings",
    authType: "apikey",
    authHeader: "bearer",
    models: [
      {
        id: "text-embedding-3-small",
        name: "Text Embedding 3 Small",
        dimensions: 1536,
        supportsVariableDimensions: true,
      },
      {
        id: "text-embedding-3-large",
        name: "Text Embedding 3 Large",
        dimensions: 3072,
        supportsVariableDimensions: true,
      },
      { id: "text-embedding-ada-002", name: "Text Embedding Ada 002", dimensions: 1536 },
    ],
  },

  // GitHub Copilot serves embeddings on the same host as its chat API. The
  // request needs the exchanged copilotToken (refreshed by
  // src/lib/embeddings/copilotToken.ts) and the chat executor's identity headers.
  // Copilot's catalog serves text-embedding-3-small and ada-002 only:
  // text-embedding-3-large answers 400 model_not_supported.
  github: {
    id: "github",
    baseUrl: "https://api.githubcopilot.com/embeddings",
    authType: "oauth",
    authHeader: "bearer",
    tokenField: "copilotToken",
    identityHeaders: "github-copilot",
    requiresArrayInput: true,
    models: [
      { id: "text-embedding-3-small", name: "Text Embedding 3 Small (GitHub)", dimensions: 1536 },
      { id: "text-embedding-ada-002", name: "Text Embedding Ada 002 (GitHub)", dimensions: 1536 },
    ],
  },

  "vercel-ai-gateway": {
    id: "vercel-ai-gateway",
    baseUrl: "https://ai-gateway.vercel.sh/v1/embeddings",
    authType: "apikey",
    authHeader: "bearer",
    models: [
      {
        id: "text-embedding-3-small",
        name: "Text Embedding 3 Small",
        dimensions: 1536,
        supportsVariableDimensions: true,
      },
      {
        id: "text-embedding-3-large",
        name: "Text Embedding 3 Large",
        dimensions: 3072,
        supportsVariableDimensions: true,
      },
    ],
  },

  upstage: {
    id: "upstage",
    baseUrl: "https://api.upstage.ai/v1/embeddings",
    authType: "apikey",
    authHeader: "bearer",
    models: [
      { id: "embedding-query", name: "Embedding Query", dimensions: 4096 },
      { id: "embedding-passage", name: "Embedding Passage", dimensions: 4096 },
    ],
  },

  mistral: {
    id: "mistral",
    baseUrl: "https://api.mistral.ai/v1/embeddings",
    authType: "apikey",
    authHeader: "bearer",
    models: [{ id: "mistral-embed", name: "Mistral Embed", dimensions: 1024 }],
  },

  together: {
    id: "together",
    baseUrl: "https://api.together.xyz/v1/embeddings",
    authType: "apikey",
    authHeader: "bearer",
    models: [
      { id: "BAAI/bge-large-en-v1.5", name: "BGE Large EN v1.5", dimensions: 1024 },
      { id: "togethercomputer/m2-bert-80M-8k-retrieval", name: "M2 BERT 80M 8K", dimensions: 768 },
    ],
  },

  fireworks: {
    id: "fireworks",
    baseUrl: "https://api.fireworks.ai/inference/v1/embeddings",
    authType: "apikey",
    authHeader: "bearer",
    models: [
      { id: "nomic-ai/nomic-embed-text-v1.5", name: "Nomic Embed Text v1.5", dimensions: 768 },
      {
        id: "accounts/fireworks/models/qwen3-embedding-8b",
        name: "Qwen3 Embedding 8B",
        dimensions: 4096,
      },
    ],
  },

  nvidia: {
    id: "nvidia",
    baseUrl: "https://integrate.api.nvidia.com/v1/embeddings",
    authType: "apikey",
    authHeader: "bearer",
    // nv-embedqa-* are asymmetric models: NVIDIA NIM rejects requests without an
    // `input_type` ("query" | "passage") with 400 "'input_type' parameter is
    // required". Default to "query" when the client omits it (issue #1378).
    models: [
      {
        id: "nvidia/nv-embedqa-e5-v5",
        name: "NV EmbedQA E5 v5",
        dimensions: 1024,
        defaultParams: { input_type: "query" },
      },
    ],
  },

  // Issue #2298: Adding DeepInfra to the embedding registry so custom
  // embedding models on the DeepInfra provider don't fail with "Unknown
  // embedding provider" when the user adds them via the dashboard.
  deepinfra: {
    id: "deepinfra",
    baseUrl: "https://api.deepinfra.com/v1/openai/embeddings",
    authType: "apikey",
    authHeader: "bearer",
    models: [
      { id: "Qwen/Qwen3-Embedding-8B", name: "Qwen3 Embedding 8B", dimensions: 4096 },
      { id: "Qwen/Qwen3-Embedding-4B", name: "Qwen3 Embedding 4B", dimensions: 2560 },
      { id: "Qwen/Qwen3-Embedding-0.6B", name: "Qwen3 Embedding 0.6B", dimensions: 1024 },
      { id: "BAAI/bge-large-en-v1.5", name: "BGE Large EN v1.5", dimensions: 1024 },
      { id: "BAAI/bge-base-en-v1.5", name: "BGE Base EN v1.5", dimensions: 768 },
      { id: "BAAI/bge-m3", name: "BGE-M3", dimensions: 1024 },
      { id: "intfloat/e5-large-v2", name: "E5 Large v2", dimensions: 1024 },
      { id: "thenlper/gte-large", name: "GTE Large", dimensions: 1024 },
    ],
  },

  // #6976 — OpenRouter serves embeddings via a dedicated OpenAI-compatible
  // /api/v1/embeddings endpoint (omitted from /v1/models, so this catalog is
  // curated rather than live-discovered). Ids verified against the API
  // reference (not the display-name collections page) at refresh time:
  // https://openrouter.ai/docs/api/reference/embeddings and
  // https://openrouter.ai/collections/embedding-models
  openrouter: {
    id: "openrouter",
    baseUrl: "https://openrouter.ai/api/v1/embeddings",
    authType: "apikey",
    authHeader: "bearer",
    models: [
      {
        id: "openai/text-embedding-3-small",
        name: "Text Embedding 3 Small (OpenRouter)",
        dimensions: 1536,
        supportsVariableDimensions: true,
      },
      {
        id: "openai/text-embedding-3-large",
        name: "Text Embedding 3 Large (OpenRouter)",
        dimensions: 3072,
        supportsVariableDimensions: true,
      },
      {
        id: "qwen/qwen3-embedding-8b",
        name: "Qwen3 Embedding 8B (OpenRouter)",
        dimensions: 4096,
      },
      {
        id: "qwen/qwen3-embedding-4b",
        name: "Qwen3 Embedding 4B (OpenRouter)",
        dimensions: 2560,
      },
      {
        id: "baai/bge-m3",
        name: "BGE-M3 (OpenRouter)",
        dimensions: 1024,
      },
      {
        id: "mistralai/mistral-embed-2312",
        name: "Mistral Embed (OpenRouter)",
        dimensions: 1024,
      },
      {
        id: "google/gemini-embedding-001",
        name: "Gemini Embedding 001 (OpenRouter)",
        dimensions: 3072,
        maxDimensions: 3072,
        supportsVariableDimensions: true,
      },
      {
        id: "google/gemini-embedding-2",
        name: "Gemini Embedding 2 (OpenRouter)",
        dimensions: 3072,
        maxDimensions: 3072,
        supportsVariableDimensions: true,
      },
      {
        id: "google/gemini-embedding-2-preview",
        name: "Gemini Embedding 2 Preview (OpenRouter)",
        dimensions: 3072,
        maxDimensions: 3072,
        supportsVariableDimensions: true,
      },
    ],
  },

  gemini: {
    id: "gemini",
    structuredInputProtocol: "gemini-embed-content",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai/embeddings",
    authType: "apikey",
    authHeader: "bearer",
    models: [
      {
        id: "gemini-embedding-2",
        name: "Gemini Embedding 2",
        dimensions: 3072,
        maxDimensions: 3072,
        supportsVariableDimensions: true,
        modalities: ["text", "image", "audio", "video", "document"],
      },
      {
        id: "gemini-embedding-2-preview",
        name: "Gemini Embedding 2 Preview",
        dimensions: 3072,
        maxDimensions: 3072,
        supportsVariableDimensions: true,
        modalities: ["text", "image", "audio", "video", "document"],
      },
      // The upstream endpoint defaults to 3072 (same as the OpenRouter entry);
      // `outputDimensionality` reduces it.
      {
        id: "gemini-embedding-001",
        name: "Gemini Embedding 001",
        dimensions: 3072,
        maxDimensions: 3072,
        supportsVariableDimensions: true,
      },
    ],
  },

  "voyage-ai": {
    id: "voyage-ai",
    baseUrl: "https://api.voyageai.com/v1/embeddings",
    authType: "apikey",
    authHeader: "bearer",
    models: [
      { id: "voyage-4-large", name: "Voyage 4 Large", dimensions: 1024 },
      { id: "voyage-4", name: "Voyage 4", dimensions: 1024 },
      { id: "voyage-4-lite", name: "Voyage 4 Lite", dimensions: 1024 },
      { id: "voyage-3-large", name: "Voyage 3 Large", dimensions: 1024 },
      { id: "voyage-3.5", name: "Voyage 3.5", dimensions: 1024 },
      { id: "voyage-3.5-lite", name: "Voyage 3.5 Lite", dimensions: 512 },
      { id: "voyage-multilingual-2", name: "Voyage Multilingual 2", dimensions: 1024 },
      { id: "voyage-code-3", name: "Voyage Code 3", dimensions: 1024 },
      { id: "voyage-code-2", name: "Voyage Code 2", dimensions: 1536 },
      { id: "voyage-finance-2", name: "Voyage Finance 2", dimensions: 1024 },
      { id: "voyage-law-2", name: "Voyage Law 2", dimensions: 1024 },
    ],
  },

  "jina-ai": {
    id: "jina-ai",
    structuredInputProtocol: "jina-v1",
    baseUrl: "https://api.jina.ai/v1/embeddings",
    authType: "apikey",
    authHeader: "bearer",
    models: [
      {
        id: "jina-embeddings-v5-text-small",
        name: "Jina Embeddings v5 Text Small",
        dimensions: 1024,
      },
      { id: "jina-embeddings-v5-text-nano", name: "Jina Embeddings v5 Text Nano", dimensions: 768 },
      {
        id: "jina-embeddings-v5-omni-small",
        name: "Jina Embeddings v5 Omni Small",
        dimensions: 1024,
        modalities: ["text", "image", "audio", "video", "document"],
      },
      {
        id: "jina-embeddings-v5-omni-nano",
        name: "Jina Embeddings v5 Omni Nano",
        dimensions: 768,
        modalities: ["text", "image", "audio", "video", "document"],
      },
      { id: "jina-code-embeddings-1.5b", name: "Jina Code Embeddings 1.5B", dimensions: 1536 },
      { id: "jina-code-embeddings-0.5b", name: "Jina Code Embeddings 0.5B", dimensions: 896 },
      {
        id: "jina-embeddings-v4",
        name: "Jina Embeddings v4",
        dimensions: 2048,
        modalities: ["text", "image", "document"],
      },
      {
        id: "jina-clip-v2",
        name: "Jina CLIP v2",
        dimensions: 1024,
        modalities: ["text", "image"],
      },
      { id: "jina-colbert-v2", name: "Jina ColBERT v2", dimensions: 128 },
    ],
  },

  // LM Studio — local OpenAI-compatible server. No auth required.
  // Models are passthrough (LM Studio exposes its own model list), so the
  // models array is empty. The baseUrl is the default LM Studio endpoint;
  // users with a configured provider_node will use that URL instead.
  lmstudio: {
    id: "lmstudio",
    baseUrl: "http://localhost:1234/v1/embeddings",
    authType: "none",
    authHeader: "none",
    models: [],
  },

  // Ollama Local — OpenAI-compatible embeddings endpoint. Ollama exposes its
  // own model catalog, but these common embedding models are useful defaults
  // for model selection and validation.
  "ollama-local": {
    id: "ollama-local",
    baseUrl: "http://localhost:11434/v1/embeddings",
    authType: "none",
    authHeader: "none",
    models: [
      { id: "embeddinggemma", name: "EmbeddingGemma" },
      { id: "nomic-embed-text", name: "Nomic Embed Text" },
      { id: "bge-m3", name: "BGE M3" },
    ],
  },

  // Issue #6660: Mixedbread AI — OpenAI-compatible /v1/embeddings, free tier
  // available (API key via signup, no card required). Model ids are the
  // upstream-qualified "mixedbread-ai/<model>" form, mirroring how `together`/
  // `fireworks` register fully-qualified upstream model ids above.
  mixedbread: {
    id: "mixedbread",
    baseUrl: "https://api.mixedbread.com/v1/embeddings",
    authType: "apikey",
    authHeader: "bearer",
    models: [
      {
        id: "mixedbread-ai/mxbai-embed-large-v1",
        name: "Mixedbread Embed Large v1",
        dimensions: 1024,
      },
      {
        id: "mixedbread-ai/mxbai-embed-2d-large-v1",
        name: "Mixedbread Embed 2D Large v1",
        dimensions: 1024,
      },
    ],
  },

  nanogpt: {
    id: "nanogpt",
    baseUrl: "https://nano-gpt.com/v1/embeddings",
    authType: "apikey",
    authHeader: "bearer",
    models: [
      {
        id: "text-embedding-3-small",
        name: "Text Embedding 3 Small",
        dimensions: 1536,
        supportsVariableDimensions: true,
      },
      {
        id: "text-embedding-3-large",
        name: "Text Embedding 3 Large",
        dimensions: 3072,
        supportsVariableDimensions: true,
      },
    ],
  },
};

/** Built-in provider aliases: resolved before (and never yield to) provider_node prefixes. */
const EMBEDDING_PROVIDER_ALIASES: Record<string, string> = {
  jina: "jina-ai",
  voyage: "voyage-ai",
  // The dashboard stores LM Studio connections under the hyphenated provider
  // id "lm-studio" while the embedding registry keys the provider "lmstudio"
  // (#11233). Alias the dashboard id so "lm-studio/<model>" resolves instead
  // of failing with an unknown-provider 400.
  "lm-studio": "lmstudio",
  gh: "github",
};

/** Dashboard aliases a configured provider_node with the same prefix overrides. */
const DEFERRED_PROVIDER_ALIASES: Record<string, string> = {
  // The dashboard alias for the ollama-local provider is "ollama", so
  // "ollama/<model>" must reach the same keyless local embedding provider.
  ollama: "ollama-local",
};

/** Family name used by clients; Jina's public SKU is omni-small. */
const EMBEDDING_MODEL_ALIASES: Record<string, string> = {
  "jina-embeddings-v5-omni": "jina-embeddings-v5-omni-small",
  // Live native catalog is gemini/gemini-embedding-2. Clients that send the
  // OpenRouter-style google/ prefix still resolve to the Gemini provider —
  // do not steal a custom provider_node whose prefix is `google`.
  "google/gemini-embedding-2": "gemini/gemini-embedding-2",
  "google/gemini-embedding-2-preview": "gemini/gemini-embedding-2-preview",
  // Shorthand forms clients send for Gemini Embedding 2.
  "gemini/embeddings-2": "gemini/gemini-embedding-2",
  "gemini/embedding-2": "gemini/gemini-embedding-2",
  "google/embeddings-2": "gemini/gemini-embedding-2",
  "google/embedding-2": "gemini/gemini-embedding-2",
  "embeddings-2": "gemini/gemini-embedding-2",
  "embedding-2": "gemini/gemini-embedding-2",
};

function applyEmbeddingModelAliases(modelStr: string): string {
  for (const [alias, canonical] of Object.entries(EMBEDDING_MODEL_ALIASES)) {
    if (modelStr === alias) return canonical;
    // Slash-containing aliases are exact-match only so
    // openrouter/google/gemini-embedding-2 stays on OpenRouter. Bare aliases
    // that canonicalize to a provider-scoped ID (embeddings-2) are exact-match
    // only too, so other-provider/embeddings-2 is not rewritten.
    if (!alias.includes("/") && !canonical.includes("/") && modelStr.endsWith(`/${alias}`)) {
      return `${modelStr.slice(0, -alias.length)}${canonical}`;
    }
  }
  return modelStr;
}

function resolveEmbeddingProviderId(providerId: string): string {
  return (
    EMBEDDING_PROVIDER_ALIASES[providerId] || DEFERRED_PROVIDER_ALIASES[providerId] || providerId
  );
}

function normalizeProviderScopedModelId(providerId: string, modelId: string): string {
  const resolvedProvider = resolveEmbeddingProviderId(providerId);
  const provider = EMBEDDING_PROVIDERS[resolvedProvider];
  if (provider?.models.some((model) => model.id === modelId)) return modelId;

  const providerScopedModelId = `${resolvedProvider}/${modelId}`;
  if (provider?.models.some((model) => model.id === providerScopedModelId)) {
    return providerScopedModelId;
  }

  return modelId.startsWith(`${providerId}/`) ? modelId.slice(providerId.length + 1) : modelId;
}

function toProviderScopedModelId(providerId: string, modelId: string): string {
  return modelId.startsWith(`${providerId}/`) ? modelId : `${providerId}/${modelId}`;
}

/**
 * Get embedding provider config by ID
 */
export function getEmbeddingProvider(providerId: string): EmbeddingProvider | null {
  return EMBEDDING_PROVIDERS[resolveEmbeddingProviderId(providerId)] || null;
}

function parseAliasedProviderModel(
  rawProvider: string,
  modelId: string,
  aliases: Record<string, string>
): { provider: string; model: string } | null {
  if (!Object.prototype.hasOwnProperty.call(aliases, rawProvider)) return null;
  const resolvedProvider = aliases[rawProvider];
  if (!Object.prototype.hasOwnProperty.call(EMBEDDING_PROVIDERS, resolvedProvider)) return null;
  return {
    provider: resolvedProvider,
    model: normalizeProviderScopedModelId(resolvedProvider, modelId),
  };
}

/**
 * Parse embedding model string (format: "provider/model" or just "model")
 * Returns { provider, model }
 */
export function parseEmbeddingModel(
  modelStr: string | null,
  dynamicProviders?: EmbeddingProvider[]
): { provider: string | null; model: string | null } {
  if (!modelStr || hasUnsafeModelIdSyntax(modelStr)) return { provider: null, model: null };
  modelStr = applyEmbeddingModelAliases(modelStr);

  // Check for "provider/model" format
  const slashIdx = modelStr.indexOf("/");
  if (slashIdx > 0) {
    const rawProvider = modelStr.slice(0, slashIdx);

    if (Object.prototype.hasOwnProperty.call(EMBEDDING_PROVIDERS, rawProvider)) {
      return {
        provider: rawProvider,
        model: normalizeProviderScopedModelId(rawProvider, modelStr.slice(slashIdx + 1)),
      };
    }

    // Phase 1: Try each hardcoded provider prefix
    for (const [providerId] of Object.entries(EMBEDDING_PROVIDERS)) {
      if (modelStr.startsWith(providerId + "/")) {
        return {
          provider: providerId,
          model: normalizeProviderScopedModelId(providerId, modelStr.slice(providerId.length + 1)),
        };
      }
    }
    const modelId = modelStr.slice(slashIdx + 1);
    // Phase 1b: Built-in aliases (jina, voyage, lm-studio) — never hijacked by a node.
    const builtIn = parseAliasedProviderModel(rawProvider, modelId, EMBEDDING_PROVIDER_ALIASES);
    if (builtIn) return builtIn;
    // Phase 2: Try dynamic provider_nodes prefix — a configured node (e.g. prefix
    // "ollama" on a LAN host) wins over the deferred dashboard aliases below.
    if (dynamicProviders) {
      for (const dp of dynamicProviders) {
        if (modelStr.startsWith(dp.id + "/")) {
          return { provider: dp.id, model: modelStr.slice(dp.id.length + 1) };
        }
      }
    }
    // Phase 2.5: Deferred dashboard aliases ("ollama" -> "ollama-local")
    const aliased = parseAliasedProviderModel(rawProvider, modelId, DEFERRED_PROVIDER_ALIASES);
    if (aliased) return aliased;
    // Phase 3: Fallback — first segment is provider
    const provider = modelStr.slice(0, slashIdx);
    const model = modelStr.slice(slashIdx + 1);
    return { provider, model };
  }

  // No provider prefix — search hardcoded providers for the model
  for (const [providerId, config] of Object.entries(EMBEDDING_PROVIDERS)) {
    if (config.models.some((m) => m.id === modelStr)) {
      return { provider: providerId, model: modelStr };
    }
  }

  return { provider: null, model: modelStr };
}

/**
 * Resolve the known vector dimension of an embedding model string
 * (format: "provider/model"). Returns undefined when the provider/model is
 * unknown or the registry has no dimension recorded for it (e.g. local/custom
 * providers) — callers treat undefined as "can't assert", not "zero".
 */
export function getEmbeddingDimension(modelStr: string): number | undefined {
  return getEmbeddingModelEntry(modelStr)?.dimensions;
}

/**
 * Resolve the registry entry for an embedding model string ("provider/model"), or
 * undefined when the provider or model is not in the static registry.
 */
export function getEmbeddingModelEntry(modelStr: string): EmbeddingModel | undefined {
  const { provider, model } = parseEmbeddingModel(modelStr);
  if (!provider || !model) return undefined;
  const config = getEmbeddingProvider(provider);
  if (!config) return undefined;
  return config.models.find((m) => m.id === model);
}

function supportsOutputDimensions(entry: EmbeddingModel, defaultDim: number, size: number) {
  if (entry.supportedDimensions) return entry.supportedDimensions.includes(size);
  if (entry.supportsVariableDimensions || entry.supportsTruncation) {
    return size >= (entry.minDimensions ?? 1) && size <= (entry.maxDimensions ?? defaultDim);
  }
  // Fixed-size model: it ignores the override and returns its default size.
  return size === defaultDim;
}

/**
 * Detect whether a set of embedding model strings spans more than one known
 * vector dimension. Vectors from models of different dimensions live in
 * incompatible spaces, so failing over between them silently corrupts any
 * vector store built on top of the proxy. Models with an *unknown* dimension
 * are ignored (conservative: we never flag a conflict we can't prove).
 */
export function detectEmbeddingDimensionConflict(
  modelStrs: string[],
  pinnedDimensions?: number
): {
  conflict: boolean;
  dimensions: Record<string, number>;
  distinct: number[];
} {
  const pinned =
    typeof pinnedDimensions === "number" &&
    Number.isInteger(pinnedDimensions) &&
    pinnedDimensions > 0
      ? pinnedDimensions
      : undefined;
  const dimensions: Record<string, number> = {};
  for (const modelStr of modelStrs) {
    const entry = getEmbeddingModelEntry(modelStr);
    const defaultDim = entry?.dimensions;
    if (!entry || typeof defaultDim !== "number") continue;
    // Every target receives the pinned `dimensions`. A model whose supported output sizes
    // include it returns vectors of that size; one that cannot (e.g. above its maximum)
    // keeps its default size, which then conflicts with the targets that honour the pin.
    dimensions[modelStr] =
      pinned !== undefined && supportsOutputDimensions(entry, defaultDim, pinned)
        ? pinned
        : defaultDim;
  }
  const distinct = [...new Set(Object.values(dimensions))].sort((a, b) => a - b);
  return { conflict: distinct.length > 1, dimensions, distinct };
}

/**
 * Resolve the model-level default request params for a given provider config and
 * model id. Returns undefined when the model has no defaults (the common case),
 * so callers only inject for models that actually carry one (e.g. NVIDIA NIM
 * asymmetric embedders requiring `input_type`). See issue #1378.
 */
export function getEmbeddingModelDefaultParams(
  providerConfig: EmbeddingProvider | null,
  modelId: string | null
): Record<string, unknown> | undefined {
  if (!providerConfig || !modelId) return undefined;
  return providerConfig.models.find((m) => m.id === modelId)?.defaultParams;
}

export function getEmbeddingModelModalities(
  providerConfig: EmbeddingProvider | null,
  modelId: string | null
): EmbeddingModality[] | undefined {
  if (!providerConfig || !modelId) return undefined;
  return providerConfig.models.find((model) => model.id === modelId)?.modalities;
}

/**
 * Get all embedding models as a flat list
 */
export function getAllEmbeddingModels() {
  const models: Array<{
    id: string;
    name: string;
    provider: string;
    dimensions: number | undefined;
  }> = [];
  for (const [providerId, config] of Object.entries(EMBEDDING_PROVIDERS)) {
    for (const model of config.models) {
      models.push({
        id: toProviderScopedModelId(providerId, model.id),
        name: model.name,
        provider: providerId,
        dimensions: model.dimensions,
      });
    }
  }
  return models;
}
