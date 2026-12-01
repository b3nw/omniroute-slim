interface VertexPublisherModel {
  name?: string;
  displayName?: string;
  description?: string;
  supportedActions?: string[];
  versionId?: string;
  [key: string]: unknown;
}

export interface VertexAnthropicDiscoveryModel {
  id: string;
  name: string;
  supportedEndpoints: string[];
  targetFormat: string;
  owned_by: string;
  description?: string;
  [key: string]: unknown;
}

const VERTEX_ANTHROPIC_PREFIX_RE =
  /^(?:projects\/[^/]+\/locations\/[^/]+\/)?publishers\/anthropic\/models\//;

export function parseVertexAnthropicModels(data: unknown): VertexAnthropicDiscoveryModel[] {
  if (!data || typeof data !== "object" || Array.isArray(data)) return [];
  const envelope = data as { models?: unknown };
  const models = Array.isArray(envelope.models) ? envelope.models : [];

  return models
    .map((m: unknown) => {
      if (!m || typeof m !== "object" || Array.isArray(m)) return null;
      const model = m as VertexPublisherModel;
      const rawName = typeof model.name === "string" ? model.name.trim() : "";
      if (!rawName) return null;
      // "publishers/anthropic/models/claude-sonnet-4-6" or
      // "projects/x/locations/y/publishers/anthropic/models/claude-sonnet-4-6"
      const id = rawName.replace(VERTEX_ANTHROPIC_PREFIX_RE, "").trim();
      if (!id) return null;

      return {
        id,
        name: (typeof model.displayName === "string" && model.displayName) || id,
        supportedEndpoints: ["chat"],
        targetFormat: "claude",
        ...(typeof model.description === "string" ? { description: model.description } : {}),
        owned_by: "anthropic",
      } satisfies VertexAnthropicDiscoveryModel;
    })
    .filter((m): m is VertexAnthropicDiscoveryModel => m !== null);
}

/**
 * Strict partner-discovery variant sharing the exact envelope (`models`) and ID
 * (`name`) contract of {@link parseVertexAnthropicModels}: returns `null` when
 * the payload is non-object, lacks a `models` array, or contains non-empty rows
 * none of which yield a valid model ID.
 */
export function parseVertexAnthropicModelsOrNull(
  data: unknown
): VertexAnthropicDiscoveryModel[] | null {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const rawModels = (data as { models?: unknown }).models;
  if (!Array.isArray(rawModels)) return null;
  const parsed = parseVertexAnthropicModels(data);
  if (rawModels.length > 0 && parsed.length === 0) return null;
  return parsed;
}
