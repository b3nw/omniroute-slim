/**
 * Model-aware adaptation of a client's native Gemini `thinkingConfig` (recorded by the
 * /v1beta ingress in the `_omnirouteGeminiThinkingConfig` hint) to the resolved target.
 *
 * A combo or fallback can route a Gemini 3 request (`thinkingLevel`) to a model with a
 * different thinking control, which rejects the foreign field with HTTP 400:
 *   - level models (Gemini 3+ / 4+, `-latest` aliases): `thinkingLevel` forwarded
 *     natively, clamped onto the target's supported efforts (registry vocabulary, else a
 *     Gemini 3 / 4 family fallback), never the deprecated `thinkingBudget`;
 *   - budget models (Gemini 2.5, 2.0-flash-thinking): `thinkingLevel` becomes a capped
 *     `thinkingBudget` (an explicit budget wins), never `thinkingLevel`;
 *   - non-thinking models (Gemini 1.x, 2.0, Gemma 4): no `thinkingConfig` at all.
 *
 * Direct Gemini, Antigravity (openai-to-gemini) and gemini-cli all resolve the hint
 * through `adaptGeminiThinkingHint`, so the three Gemini-family targets cannot drift.
 */

import {
  capThinkingBudget,
  getDefaultThinkingBudget,
  getResolvedModelCapabilities,
} from "../../../src/lib/modelCapabilities.ts";
import { getModelSpec } from "../../../src/shared/constants/modelSpecs.ts";
import { getRegisteredProviders, getRegistryEntry } from "../../config/providerRegistry.ts";
import { buildGeminiThinkingConfig } from "./geminiHelper.ts";
import type { GeminiThinkingHint } from "./geminiV1betaHints.ts";

export type GeminiThinkingModelKind = "level" | "budget" | "none" | "unknown";

export type AdaptedGeminiThinkingConfig = {
  thinkingLevel?: string;
  thinkingBudget?: number;
  includeThoughts?: boolean;
};

/** Bare model id: provider / `models/` prefix and a trailing `:thinking` removed. */
export function normalizeGeminiModelId(model: string): string {
  if (!model || typeof model !== "string") return "";
  const rawModel = model.includes("/") ? (model.split("/").pop() ?? model) : model;
  return rawModel.replace(/:thinking$/, "");
}

export function isGemini3(model: string): boolean {
  const baseModel = normalizeGeminiModelId(model);
  return baseModel.startsWith("gemini-3-") || baseModel.startsWith("gemini-3.");
}

/**
 * Gemini 3 models that accept THINKING_LEVEL_MINIMAL (mirrors the Gemini registry's
 * `supportedThinkingEfforts`). Newer Flash generations (3.7/3.8, the
 * `gemini-flash-latest` alias) and every Pro model reject it with a 400.
 */
export function supportsGemini3MinimalThinking(baseModel: string): boolean {
  const normalized = baseModel.toLowerCase().replace(/:thinking$/, "");
  return (
    normalized.includes("flash-lite") ||
    normalized.includes("gemini-3.1-flash-image") ||
    /^(?:models\/)?gemini-3(?:\.[056])?-flash(?:-|$)/.test(normalized)
  );
}

/** Ordered effort ladder (same order as executors/base/reasoningEffort.ts). */
const EFFORT_RANK: Record<string, number> = {
  none: 0,
  off: 0,
  disable: 0,
  disabled: 0,
  minimal: 1,
  low: 2,
  medium: 3,
  high: 4,
  xhigh: 5,
  max: 6,
};

/** Registry formats served by the Gemini wire protocol (direct, Antigravity, gemini-cli). */
const GEMINI_FAMILY_FORMATS = new Set(["gemini", "antigravity", "gemini-cli"]);

/** Effort / tier variant suffix (`gemini-4-argon-high`) stripped for one retry. */
const EFFORT_VARIANT_SUFFIX = /-(?:xhigh|high|medium|low|minimal|tiered)$/;

/** First Gemini-family registry model (id or alias) that declares its efforts. */
function findGeminiFamilyRegistryEfforts(idLower: string): readonly string[] | null {
  for (const provider of getRegisteredProviders()) {
    const entry = getRegistryEntry(provider);
    if (!entry || !GEMINI_FAMILY_FORMATS.has(entry.format)) continue;
    const model = (entry.models ?? []).find(
      (candidate) =>
        (candidate.id.toLowerCase() === idLower ||
          candidate.aliases?.some((alias) => alias.toLowerCase() === idLower)) &&
        Array.isArray(candidate.supportedThinkingEfforts) &&
        candidate.supportedThinkingEfforts.length > 0
    );
    if (model?.supportedThinkingEfforts) return model.supportedThinkingEfforts;
  }
  return null;
}

/** Gemini 3 / 4 family vocabulary for ids no registry entry describes. */
function geminiFamilyFallbackEfforts(baseModel: string): readonly string[] | null {
  const id = baseModel.toLowerCase();
  if (id === "gemini-4-hydrogen" || id.startsWith("gemini-4-hydrogen-")) {
    return ["low", "medium", "high", "xhigh"];
  }
  if (/^gemini-4(?:[.-]|$)/.test(id)) return ["low", "medium", "high"];
  if (id === "gemini-flash-latest" || id === "gemini-pro-latest") return ["low", "medium", "high"];
  if (id === "gemini-flash-lite-latest") return ["minimal", "low", "medium", "high"];
  if (id === "gemini-3-pro-image") return ["low", "high"];
  if (id === "gemini-3.1-flash-image" || id === "gemini-3.1-flash-lite-image") {
    return ["minimal", "high"];
  }
  if (isGemini3(baseModel)) {
    return supportsGemini3MinimalThinking(baseModel)
      ? ["minimal", "low", "medium", "high"]
      : ["low", "medium", "high"];
  }
  return null;
}

/**
 * Thinking efforts the target accepts: an explicit provider's resolved capabilities
 * (operator override or its registry row), else any Gemini-family registry entry for the
 * bare id (or its effort-variant base), else the family fallback. Null = unrestricted.
 */
function resolveSupportedGeminiThinkingEfforts(modelOrBase: string): readonly string[] | null {
  const baseModel = normalizeGeminiModelId(modelOrBase);
  const baseLower = baseModel.toLowerCase();
  if (modelOrBase.includes("/") && !/^models\//i.test(modelOrBase)) {
    const explicit = getResolvedModelCapabilities(
      modelOrBase.replace(/:thinking$/, "")
    ).supportedThinkingEfforts;
    if (Array.isArray(explicit) && explicit.length > 0) return explicit;
  }
  const registry =
    findGeminiFamilyRegistryEfforts(baseLower) ??
    (EFFORT_VARIANT_SUFFIX.test(baseLower)
      ? findGeminiFamilyRegistryEfforts(baseLower.replace(EFFORT_VARIANT_SUFFIX, ""))
      : null);
  return registry ?? geminiFamilyFallbackEfforts(baseModel);
}

type RankedEffort = { effort: string; rank: number };

/** Clamped spelling of one level, or null when it is supported / not an effort. */
function clampLevel(level: string, supported: RankedEffort[]): string | null {
  const [, prefix = "", bare = ""] = /^(thinking_level_)?(.*)$/i.exec(level.trim()) ?? [];
  const requestedRank = EFFORT_RANK[bare.toLowerCase()];
  if (requestedRank === undefined) return null;
  if (supported.some((entry) => entry.rank === requestedRank)) return null;
  // Smallest supported tier at or above the request, else the ceiling.
  const target =
    supported.find((entry) => entry.rank >= requestedRank) ?? supported[supported.length - 1];
  const isUpper = bare === bare.toUpperCase() && bare !== bare.toLowerCase();
  return `${prefix}${isUpper ? target.effort.toUpperCase() : target.effort}`;
}

/**
 * Clamp `thinkingLevel` / `thinking_level` onto the target's supported efforts (below
 * the floor up, above the ceiling down, gaps up to the next tier), preserving the key
 * name, `THINKING_LEVEL_` prefix and letter case. Unknown tokens (`AUTO`, `UNSPECIFIED`)
 * and unrestricted models pass through. Returns the input itself when nothing changes;
 * never mutates it.
 */
export function clampThinkingConfigLevelIfUnsupported(
  thinkingConfig: Record<string, unknown>,
  modelOrBase: string
): Record<string, unknown> {
  const efforts = resolveSupportedGeminiThinkingEfforts(modelOrBase);
  const supported = [...new Set((efforts ?? []).map((effort) => effort.toLowerCase()))]
    .filter((effort) => EFFORT_RANK[effort] !== undefined)
    .map((effort) => ({ effort, rank: EFFORT_RANK[effort] }))
    .sort((a, b) => a.rank - b.rank);
  if (supported.length === 0) return thinkingConfig;

  let out = thinkingConfig;
  for (const key of ["thinkingLevel", "thinking_level"]) {
    const level = thinkingConfig[key];
    const clamped = typeof level === "string" ? clampLevel(level, supported) : null;
    if (clamped === null) continue;
    if (out === thinkingConfig) out = { ...thinkingConfig };
    out[key] = clamped;
  }
  return out;
}

/** Which thinking control the target accepts; "unknown" keeps the hint as-is. */
export function classifyGeminiThinkingModel(model: string): GeminiThinkingModelKind {
  const id = normalizeGeminiModelId(model).toLowerCase();
  if (id.startsWith("gemma-4")) return "none";
  if (/^gemini-(?:1|2\.0)(?:[.-]|$)/.test(id)) return id.includes("thinking") ? "budget" : "none";
  if (/^gemini-[34](?:[.-]|$)/.test(id)) return "level";
  if (/^gemini-2\.5(?:[.-]|$)/.test(id)) return "budget";
  return "unknown";
}

/** Gemini / Gemma models that reject any thinkingConfig (budget or level). */
export function isNonThinkingGeminiModel(model: string): boolean {
  return classifyGeminiThinkingModel(model) === "none";
}

/** Budget for a `thinkingLevel` on a budget-only model, capped to the model's ceiling. */
function thinkingLevelToBudget(baseModel: string, level: string): number | undefined {
  const key = level.toUpperCase().replace(/^THINKING_LEVEL_/, "");
  if (key === "NONE" || key === "OFF" || key === "DISABLE" || key === "DISABLED") return 0;
  if (key === "MINIMAL" || key === "LOW") return capThinkingBudget(baseModel, 1024);
  if (key === "MEDIUM") {
    return capThinkingBudget(baseModel, getDefaultThinkingBudget(baseModel) || 8192);
  }
  if (key === "HIGH" || key === "MAX" || key === "XHIGH" || key === "AUTO") {
    return capThinkingBudget(baseModel, 32768);
  }
  return undefined;
}

/** Capped budget through buildGeminiThinkingConfig (Flash-Lite drops a zero budget). */
function budgetConfig(
  baseModel: string,
  budget: number,
  includeThoughts: boolean | undefined
): AdaptedGeminiThinkingConfig | null {
  const capped = capThinkingBudget(baseModel, budget);
  if (capped !== 0 || getModelSpec(baseModel)?.thinkingBudgetCap !== 0) {
    return buildGeminiThinkingConfig(baseModel, capped, includeThoughts ?? capped !== 0);
  }
  return includeThoughts !== undefined ? { includeThoughts } : null;
}

/**
 * The thinkingConfig the resolved target accepts for the client's exact hint, or null
 * when nothing applies (the caller keeps its reasoning_effort / default paths — except
 * for non-thinking models, which the caller must guard itself).
 */
export function adaptGeminiThinkingHint(
  model: string,
  hint: GeminiThinkingHint
): AdaptedGeminiThinkingConfig | null {
  const kind = classifyGeminiThinkingModel(model);
  if (kind === "none") return null;
  const baseModel = normalizeGeminiModelId(model);
  const { thinkingLevel, thinkingBudget, includeThoughts } = hint;

  if (thinkingLevel && kind !== "budget") {
    // The full id, so a provider-prefixed target consults that provider's capabilities.
    const clamped = clampThinkingConfigLevelIfUnsupported({ thinkingLevel }, model);
    return {
      thinkingLevel: String(clamped.thinkingLevel),
      includeThoughts: includeThoughts ?? true,
    };
  }
  if (thinkingBudget !== undefined) return budgetConfig(baseModel, thinkingBudget, includeThoughts);
  const levelBudget = thinkingLevel ? thinkingLevelToBudget(baseModel, thinkingLevel) : undefined;
  if (levelBudget !== undefined) return budgetConfig(baseModel, levelBudget, includeThoughts);
  return includeThoughts !== undefined ? { includeThoughts } : null;
}
