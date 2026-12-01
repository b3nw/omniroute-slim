import { wildcardMatch } from "@omniroute/open-sse/services/wildcardRouter.ts";
import { OLLAMA_PROVIDER_IDS, ollamaLatestAlias } from "@/lib/providerModels/localModelCandidates";
import { resolveProviderId } from "@/shared/constants/providers";

type JsonRecord = Record<string, unknown>;

interface ConnectionLike {
  provider?: string | null;
  providerSpecificData?: unknown;
}

function asRecord(value: unknown): JsonRecord {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonRecord) : {};
}

function normalizePattern(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim();
  if (!normalized || normalized === "**") return null;
  return normalized;
}

function toPatternList(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.map(normalizePattern).filter((pattern): pattern is string => Boolean(pattern));
  }
  if (typeof value === "string") {
    return value
      .split(",")
      .map(normalizePattern)
      .filter((pattern): pattern is string => Boolean(pattern));
  }
  return [];
}

function uniquePatterns(patterns: string[]): string[] {
  return Array.from(new Set(patterns));
}

/** Index of an outer `ollama-local/` or `ollama/` prefix's slash, else -1. */
function ollamaPrefixSlash(modelId: string): number {
  const firstSlash = modelId.indexOf("/");
  const hasPrefix = firstSlash > 0 && firstSlash < modelId.length - 1;
  return hasPrefix && OLLAMA_PROVIDER_IDS.has(modelId.slice(0, firstSlash)) ? firstSlash : -1;
}

/** An Ollama provider scope (either spelling) or an Ollama-prefixed model id. */
function isOllamaScope(modelIdWithout1m: string, providerId?: string | null): boolean {
  if (typeof providerId === "string" && providerId.length > 0) {
    if (OLLAMA_PROVIDER_IDS.has(providerId)) return true;
    if (OLLAMA_PROVIDER_IDS.has(resolveProviderId(providerId))) return true;
  }
  return ollamaPrefixSlash(modelIdWithout1m) > 0;
}

/**
 * Ollama serves `base` and `base:latest` as one model: in an Ollama scope add the id
 * with its outer `ollama(-local)/` prefix stripped once (inner namespaces such as
 * `team/encoder` stay) and every candidate's `:latest` toggle. Explicit tags stay as-is.
 */
function addOllamaCandidates(candidates: Set<string>, withoutExtendedContext: string): void {
  const prefixSlash = ollamaPrefixSlash(withoutExtendedContext);
  if (prefixSlash > 0) candidates.add(withoutExtendedContext.slice(prefixSlash + 1));
  for (const candidate of [...candidates]) {
    if (candidate.endsWith("[1m]")) continue;
    const alias = ollamaLatestAlias(candidate);
    if (alias) candidates.add(alias);
  }
}

export function getModelMatchCandidates(modelId: string, providerId?: string | null): string[] {
  const normalized = modelId.trim();
  if (!normalized) return [];

  const withoutExtendedContext = normalized.endsWith("[1m]") ? normalized.slice(0, -4) : normalized;
  const lastSlashIndex = withoutExtendedContext.lastIndexOf("/");
  const rawModel =
    lastSlashIndex >= 0 ? withoutExtendedContext.slice(lastSlashIndex + 1) : withoutExtendedContext;

  const candidates = new Set([normalized, withoutExtendedContext, rawModel].filter(Boolean));
  if (isOllamaScope(withoutExtendedContext, providerId)) {
    addOllamaCandidates(candidates, withoutExtendedContext);
  }
  return Array.from(candidates);
}

export function normalizeExcludedModelPatterns(value: unknown): string[] {
  return uniquePatterns(toPatternList(value));
}

export function getConnectionExcludedModels(providerSpecificData: unknown): string[] {
  const data = asRecord(providerSpecificData);
  return normalizeExcludedModelPatterns(data.excludedModels ?? data.excluded_models);
}

export function isModelExcludedByConnection(
  modelId: unknown,
  providerSpecificData: unknown,
  providerId?: string | null
): boolean {
  if (typeof modelId !== "string" || modelId.trim().length === 0) return false;

  const candidates = getModelMatchCandidates(modelId, providerId);
  const excludedModels = getConnectionExcludedModels(providerSpecificData);
  if (candidates.length === 0 || excludedModels.length === 0) return false;

  return excludedModels.some((pattern) =>
    candidates.some((candidate) => wildcardMatch(candidate, pattern))
  );
}

export function normalizeAllowedModelPatterns(value: unknown): string[] {
  return uniquePatterns(toPatternList(value));
}

export function getConnectionAllowedModels(providerSpecificData: unknown): string[] {
  const data = asRecord(providerSpecificData);
  return normalizeAllowedModelPatterns(data.allowedModels ?? data.allowed_models);
}

/**
 * Per-connection allowlist (`allowedModels`). Default open: an absent or empty
 * allowlist permits every model. When populated, only models matching one of
 * the wildcard patterns are permitted. The `excludedModels` denylist always
 * takes precedence — a model matching both lists is rejected.
 */
export function isModelAllowedByConnection(
  modelId: unknown,
  providerSpecificData: unknown,
  providerId?: string | null
): boolean {
  if (isModelExcludedByConnection(modelId, providerSpecificData, providerId)) return false;

  const allowedModels = getConnectionAllowedModels(providerSpecificData);
  if (allowedModels.length === 0) return true;
  if (typeof modelId !== "string" || modelId.trim().length === 0) return true;

  const candidates = getModelMatchCandidates(modelId, providerId);
  return allowedModels.some((pattern) =>
    candidates.some((candidate) => wildcardMatch(candidate, pattern))
  );
}

export function hasEligibleConnectionForModel(
  connections: ConnectionLike[] | null | undefined,
  modelId: unknown,
  providerId?: string | null
): boolean {
  if (!Array.isArray(connections) || connections.length === 0) return false;

  return connections.some((connection) =>
    isModelAllowedByConnection(
      modelId,
      connection?.providerSpecificData,
      providerId ?? connection?.provider
    )
  );
}

/**
 * #11089: does this connection's *synced* inventory advertise the model?
 *
 * Unlike `excludedModels` (a manually maintained denylist) this reads the
 * per-connection catalog written by model discovery, so a multi-host local
 * provider never routes a model to a host that never had it. Ids are matched
 * with the same candidate semantics as the denylist (provider prefix and the
 * `[1m]` extended-context suffix are tolerated), but never as wildcard
 * patterns — a synced id is a literal.
 *
 * Fails OPEN on an empty inventory: a host that has not been synced yet is
 * "unknown", not "does not have it".
 */
export function isModelAdvertisedByConnection(
  modelId: unknown,
  advertisedModelIds: ReadonlySet<string> | null | undefined,
  providerId?: string | null
): boolean {
  if (!advertisedModelIds || advertisedModelIds.size === 0) return true;
  if (typeof modelId !== "string" || modelId.trim().length === 0) return true;

  return getModelMatchCandidates(modelId, providerId).some((candidate) =>
    advertisedModelIds.has(candidate)
  );
}
