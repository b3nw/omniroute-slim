import {
  getModelEndpointDecision,
  isChatEndpoint,
  normalizeEndpointTag,
} from "@omniroute/open-sse/services/modelEndpointPolicy";
import { isModelSelectable } from "@omniroute/open-sse/services/modelLifecycle";
import { isDecisionsOnlyModel } from "@omniroute/open-sse/config/decisionsProviders";

type CatalogModelPolicyInput = {
  id: string;
  supportedEndpoints?: readonly string[];
};

/**
 * A decisions-only model (TypeSafe Jev, Gemini Decision 1; #39) explicitly tagged
 * `decisions` with no chat endpoint is listed as `type: "decisions"` — the row the
 * decision catalog (/v1/systemone/models) serves. Untagged rows stay excluded.
 */
function isExplicitDecisionsRow(provider: string, model: CatalogModelPolicyInput): boolean {
  const endpoints = model.supportedEndpoints ?? [];
  return (
    isDecisionsOnlyModel(provider, model.id) &&
    endpoints.some((endpoint) => normalizeEndpointTag(endpoint) === "decisions") &&
    !endpoints.some(isChatEndpoint)
  );
}

export function isUnifiedChatSourceModelSelectable(
  provider: string,
  model: CatalogModelPolicyInput
): boolean {
  if (!isModelSelectable(provider, model.id)) return false;
  if (isExplicitDecisionsRow(provider, model)) return true;
  return (
    getModelEndpointDecision(provider, model.id, model.supportedEndpoints).reason !==
    "provider-policy"
  );
}
