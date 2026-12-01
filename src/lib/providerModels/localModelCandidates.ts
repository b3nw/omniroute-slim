/**
 * Self-hosted model id candidates shared by credential selection, synced endpoint
 * routing and bare-model inference. Ollama serves `base` and `base:latest` as the
 * same model, so either spelling must match a host that advertised the other.
 * Namespaced ids (`team/encoder`) stay distinct from their last segment (`encoder`).
 *
 * Pure leaf module: no DB access.
 */
import { resolveProviderId } from "@/shared/constants/providers";

export const OLLAMA_PROVIDER_IDS = new Set(["ollama-local", "ollama"]);

const LATEST_TAG = ":latest";

/** Ollama serves `base` and `base:latest` as one model. */
export function ollamaLatestAlias(modelId: string): string | null {
  if (modelId.endsWith(LATEST_TAG)) return modelId.slice(0, -LATEST_TAG.length);
  return modelId.includes(":") ? null : `${modelId}${LATEST_TAG}`;
}

function stripExtendedContextSuffix(value: string): string {
  return value.endsWith("[1m]") ? value.slice(0, -4) : value;
}

function isOllamaProvider(providerId: string): boolean {
  return (
    OLLAMA_PROVIDER_IDS.has(providerId) || OLLAMA_PROVIDER_IDS.has(resolveProviderId(providerId))
  );
}

function withOllamaToggle(providerId: string, candidates: Set<string>): Set<string> {
  if (!isOllamaProvider(providerId)) return candidates;
  for (const candidate of [...candidates]) {
    const alias = ollamaLatestAlias(candidate);
    if (alias) candidates.add(alias);
  }
  return candidates;
}

function baseCandidates(modelId: string): Set<string> {
  const trimmed = modelId.trim();
  return new Set([trimmed, stripExtendedContextSuffix(trimmed)].filter(Boolean));
}

/** The full upstream id (minus `[1m]`) plus Ollama's `:latest` toggle; never splits `/`. */
export function exactOrOllamaLatestCandidates(providerId: string, modelId: string): Set<string> {
  return withOllamaToggle(providerId, baseCandidates(modelId));
}

/** Does `prefix` name `providerId` (its id, alias, or an Ollama / LM Studio spelling)? */
function isOuterProviderPrefix(providerId: string, prefix: string): boolean {
  const canonical = resolveProviderId(providerId);
  if (prefix === providerId || prefix === canonical) return true;
  if (resolveProviderId(prefix) === canonical) return true;
  if (isOllamaProvider(providerId) && OLLAMA_PROVIDER_IDS.has(prefix)) return true;
  const isLmStudio = canonical === "lm-studio" || providerId === "lmstudio";
  return isLmStudio && (prefix === "lm-studio" || prefix === "lmstudio");
}

/**
 * `provider/model` for a model id under `providerId`. Only a first segment that names
 * the provider counts as already qualified, so a namespaced id stays nested
 * (`team/encoder` on ollama-local -> `ollama-local/team/encoder`, `openai/gpt-4o` on
 * openrouter -> `openrouter/openai/gpt-4o`, `ollama/team/encoder` is kept).
 */
export function qualifyModelIdForProvider(providerId: string, modelId: string): string {
  const trimmed = modelId.trim();
  const firstSlash = trimmed.indexOf("/");
  if (firstSlash > 0 && isOuterProviderPrefix(providerId, trimmed.slice(0, firstSlash))) {
    return trimmed;
  }
  return `${providerId}/${trimmed}`;
}

/**
 * Exact candidates, plus the id with ONE outer `provider/` prefix stripped when that
 * prefix names `providerId` (inner namespaces like `team/encoder` stay intact), plus
 * Ollama's implicit `:latest` tag (`base` ↔ `base:latest`).
 */
export function buildSelfHostedModelCandidates(providerId: string, modelId: string): Set<string> {
  const candidates = baseCandidates(modelId);
  const base = stripExtendedContextSuffix(modelId.trim());
  const firstSlash = base.indexOf("/");
  if (firstSlash > 0 && firstSlash < base.length - 1) {
    if (isOuterProviderPrefix(providerId, base.slice(0, firstSlash))) {
      candidates.add(base.slice(firstSlash + 1));
    }
  }
  return withOllamaToggle(providerId, candidates);
}
