import { toNumber } from "@/shared/utils/numeric";

export type PricingByProvider = Record<string, Record<string, Record<string, unknown>>>;
type ComputeCostFromPricing = (
  pricing: Record<string, unknown> | null | undefined,
  tokens: Record<string, number | undefined> | null | undefined,
  options?: Record<string, unknown>
) => number;
type GetCodexFastCostMultiplier = (
  provider: string | null | undefined,
  model: string | null | undefined,
  serviceTier: string | null | undefined
) => number;

export function toStringValue(value: unknown, fallback = ""): string {
  return typeof value === "string" && value.trim().length > 0 ? value : fallback;
}

export function roundCost(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

export function normalizeServiceTier(value: unknown): "standard" | "priority" | "flex" {
  const tier = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (tier === "priority" || tier === "fast") return "priority";
  if (tier === "flex") return "flex";
  return "standard";
}

export function getServiceTierLabelId(serviceTier: string): string {
  return normalizeServiceTier(serviceTier);
}

function findKeyInsensitive(obj: Record<string, any> | undefined | null, key: string): any {
  if (!obj || !key) return undefined;
  return obj[key.toLowerCase()];
}

function uniqueValues(values: Array<string | null | undefined>): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    const normalized = typeof value === "string" ? value.trim().toLowerCase() : "";
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    result.push(normalized);
  }
  return result;
}

function stripCodexEffortSuffix(model: string): string {
  return model.replace(/-(?:xhigh|high|medium|low|none)$/i, "");
}

function getPricingModelCandidates(
  model: string,
  normalizeModelName: (model: string) => string
): string[] {
  const normalizedModel = normalizeModelName(model);
  const lowerModel = model.toLowerCase();
  const lowerNormalized = normalizedModel.toLowerCase();
  const hyphenModel = lowerModel.replace(/\./g, "-");
  const hyphenNormalized = lowerNormalized.replace(/\./g, "-");
  const effortBaseModel = stripCodexEffortSuffix(lowerNormalized);

  return uniqueValues([
    lowerModel,
    lowerNormalized,
    hyphenModel,
    hyphenNormalized,
    effortBaseModel,
    effortBaseModel.replace(/\./g, "-"),
    lowerNormalized === "codex-auto-review" ? "gpt-5.5" : null,
  ]);
}

function resolveProviderPricing(
  pricingByProvider: PricingByProvider,
  providerAliasMap: Record<string, string>,
  providerRaw: string
): Record<string, unknown> | null {
  const lower = providerRaw.toLowerCase();
  const direct = findKeyInsensitive(pricingByProvider, lower);
  if (direct) return direct;
  // providerAliasMap maps ID -> ALIAS. So if lower is "codex", alias is "cx".
  const aliasPricing = findKeyInsensitive(pricingByProvider, providerAliasMap[lower]);
  if (aliasPricing) return aliasPricing;
  // In case lower was an ALIAS and we want to try the ID (reverse search values).
  for (const [id, alias] of Object.entries(providerAliasMap)) {
    if (alias.toLowerCase() !== lower) continue;
    const pricing = findKeyInsensitive(pricingByProvider, id);
    if (pricing) return pricing;
  }
  const withoutRegion = lower.replace(/-cn$/, "");
  const regionPricing =
    withoutRegion && withoutRegion !== lower
      ? findKeyInsensitive(pricingByProvider, withoutRegion)
      : null;
  if (regionPricing) return regionPricing;
  // Hardcoded known fallbacks
  return lower === "antigravity" ? (findKeyInsensitive(pricingByProvider, "ag") ?? null) : null;
}

function findModelPricing(
  providerPricing: Record<string, unknown> | null | undefined,
  candidates: string[]
): Record<string, unknown> | null {
  if (!providerPricing || typeof providerPricing !== "object") return null;
  for (const candidate of candidates) {
    const pricing = findKeyInsensitive(providerPricing, candidate);
    if (pricing) return pricing;
  }
  return null;
}

export function resolveModelPricing(
  pricingByProvider: PricingByProvider,
  providerAliasMap: Record<string, string>,
  providerRaw: string,
  model: string,
  normalizeModelName: (model: string) => string
): Record<string, unknown> | null {
  const providerPricing = resolveProviderPricing(
    pricingByProvider,
    providerAliasMap,
    providerRaw || ""
  );
  const candidates = getPricingModelCandidates(model, normalizeModelName);
  let pricing = findModelPricing(providerPricing, candidates);
  if (!pricing) {
    // Global fallback: search all providers for this exact model (helps with aliases)
    for (const provider of Object.values(pricingByProvider)) {
      pricing = findModelPricing(provider, candidates);
      if (pricing) break;
    }
  }
  // :free models have no pricing entry and must not fall back to arbitrary rates.
  if (pricing || model.endsWith(":free")) return pricing;
  // Last resort fallback for historical usage (e.g. "gpt-4" missing, matches "gpt-4.1")
  if (providerPricing && typeof providerPricing === "object") {
    const lowerModel = model.toLowerCase();
    for (const [key, value] of Object.entries(providerPricing)) {
      if (key.includes(lowerModel) || lowerModel.includes(key)) {
        return value as Record<string, unknown>;
      }
    }
  }
  return null;
}

export function computeUsageRowCost(
  input: object,
  pricingByProvider: PricingByProvider,
  providerAliasMap: Record<string, string>,
  normalizeModelName: (model: string) => string,
  computeCostFromPricing: ComputeCostFromPricing
): number {
  // Concrete query rows have no index signature; widen only at this boundary.
  const row = input as Record<string, unknown>;
  const provider = toStringValue(row.provider);
  const model = toStringValue(row.model);
  if (!provider || !model) return 0;
  const serviceTier = normalizeServiceTier(row.serviceTier ?? row.service_tier);

  const pricing = resolveModelPricing(
    pricingByProvider,
    providerAliasMap,
    provider,
    model,
    normalizeModelName
  );
  if (!pricing) return 0;

  return computeCostFromPricing(
    pricing,
    {
      input: toNumber(row.promptTokens),
      output: toNumber(row.completionTokens),
      cacheRead: toNumber(row.cacheReadTokens),
      cacheCreation: toNumber(row.cacheCreationTokens),
      reasoning: toNumber(row.reasoningTokens),
    },
    {
      provider,
      model,
      serviceTier,
      flatRateAsZero: true,
    }
  );
}

export function computeUsageRowStandardCost(
  input: object,
  pricingByProvider: PricingByProvider,
  providerAliasMap: Record<string, string>,
  normalizeModelName: (model: string) => string,
  computeCostFromPricing: ComputeCostFromPricing
): number {
  return computeUsageRowCost(
    { ...input, serviceTier: "standard", service_tier: "standard" },
    pricingByProvider,
    providerAliasMap,
    normalizeModelName,
    computeCostFromPricing
  );
}

export function computeUsageSavingsTokens(
  input: object,
  serviceTier: string,
  getCodexFastCostMultiplier: GetCodexFastCostMultiplier
): number {
  const row = input as Record<string, unknown>;
  const provider = toStringValue(row.provider);
  const model = toStringValue(row.model);
  const totalTokens = toNumber(row.totalTokens);
  if (!provider || !model || totalTokens <= 0) return 0;

  const standardMultiplier = getCodexFastCostMultiplier(provider, model, "standard");
  if (standardMultiplier <= 0) return 0;

  const actualMultiplier = getCodexFastCostMultiplier(provider, model, serviceTier);
  const savingsRatio = Math.max(0, (standardMultiplier - actualMultiplier) / standardMultiplier);
  return totalTokens * savingsRatio;
}
