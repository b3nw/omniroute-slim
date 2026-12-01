/**
 * Usage Fetcher - Get usage data from provider APIs
 *
 * This module is the dispatcher (orchestration) layer: it maps a provider name
 * to the per-provider usage fetcher leaf under `./usage/<provider>.ts` and
 * shapes the connection into the args each leaf expects. The provider-specific
 * fetcher/parser logic itself lives in those leaves so this file stays flat.
 * External consumers import `getUsageForProvider` / `USAGE_FETCHER_PROVIDERS`
 * (and the re-exported helpers) from here — the leaf split is an internal
 * implementation detail.
 */

import {
  extractCodeAssistOnboardTierId,
  extractCodeAssistSubscriptionTier,
} from "./codeAssistSubscription.ts";
import { toDisplayLabel } from "./usage/scalars.ts";
import { parseResetTime, createQuotaFromUsage } from "./usage/quota.ts";
import {
  getMiniMaxUsage,
  getMiniMaxPlanLabel,
  getMiniMaxSessionTotal,
  inferMiniMaxPlanLabelFromTotals,
  getMiniMaxQuotaResetAt,
  isMiniMaxTextQuotaModel,
  getMiniMaxWeeklyTotal,
  createMiniMaxQuotaFromCount,
  createMiniMaxQuotaFromPercent,
  getMiniMaxRemainingPercent,
  getMiniMaxAuthErrorMessage,
  getMiniMaxErrorSummary,
} from "./usage/minimax.ts";
import { getGlmUsage } from "./usage/glm.ts";
// Re-exported para o teste glm-coding-plan-monthly (importa de services/usage).
export { glmMonthlyRemainingPercentage } from "./usage/glm.ts";
import {
  getAntigravityUsage,
  getAntigravityPlanLabel,
  mapCodeAssistSubscriptionToPlanLabel,
  mapCodeAssistTierIdToLabel,
  mapSubscriptionTierStringToPlanLabel,
} from "./usage/antigravity.ts";
import { getCursorUsage } from "./usage/cursor.ts";
import { getKimiUsage } from "./usage/kimi.ts";
import { getCodexUsage } from "./usage/codex.ts";
import { getClaudeUsage, getClaudePlanLabel } from "./usage/claude.ts";
import { getKiroUsage, buildKiroUsageResult, discoverKiroProfileArn } from "./usage/kiro.ts";
// Re-exported para os testes kiro-* (importam de services/usage).
export { buildKiroUsageResult, discoverKiroProfileArn } from "./usage/kiro.ts";
import { getAdobeFireflyUsage } from "./usage/adobeFirefly.ts";
import { getOpenrouterUsage } from "./usage/openrouter.ts";
import { getOllamaCloudUsage, getOpenCodeGoUsage } from "./opencodeOllamaUsage.ts";
import { getCodeBuddyCnUsage } from "./usage/codebuddy-cn.ts";
import { getPromptQlUsage } from "./usage/promptql.ts";
import { getHyperAgentUsage } from "./usage/hyperagent.ts";
import { getGitHubUsage, formatGitHubQuotaSnapshot, inferGitHubPlanName } from "./usage/github.ts";
import { getCrofUsage } from "./usage/crof.ts";
import { getNanoGptUsage } from "./usage/nanogpt.ts";
import { getQoderUsage, parseQoderUserStatusUsage } from "./usage/qoder.ts";
// Re-exported para o teste qoder-usage-quota (importa parseQoderUserStatusUsage de services/usage).
export { parseQoderUserStatusUsage } from "./usage/qoder.ts";
import { getOpencodeUsage } from "./usage/opencode.ts";
import { getDeepseekUsage } from "./usage/deepseek.ts";
import { getBailianCodingPlanUsage } from "./usage/bailian.ts";
import { getVertexUsage } from "./usage/vertex.ts";
import { getXiaomiMimoUsage } from "./usage/xiaomi-mimo.ts";
import { getXaiUsage } from "./usage/xai.ts";
import { getXaiOauthUsage } from "./usage/xaiOauth.ts";
import { getGrokCliUsage } from "./usage/grokCli.ts";
import { getFirecrawlUsage } from "./usage/firecrawl.ts";
import { getVolcenginePlanUsage } from "./usage/volcenginePlan.ts";
import { getCommandCodeUsage } from "./usage/command-code.ts";
import { getQwenTokenPlanUsage } from "./usage/qwen-token-plan.ts";
import { getConolUsage } from "./conolUsage.ts";
import { getAgentrouterUsage } from "./usage/agentrouter.ts";
import { getInferxUsage } from "./usage/inferx.ts";
import { isInferxUsageConnection } from "@/shared/utils/inferxConnection";
import { getKilocodeUsage } from "./usage/kilocode.ts";
import { getMistralUsage } from "./usage/mistral.ts";
import { getGeminiAiStudioUsage } from "./usage/gemini-ai-studio.ts";
import {
  fetchGeminiCliUsage,
  getGeminiCliUsage,
  parseGeminiCliQuotaResponse,
} from "./usage/gemini-cli.ts";
export { fetchGeminiCliUsage, getGeminiCliUsage, parseGeminiCliQuotaResponse };

type JsonRecord = Record<string, unknown>;
type UsageProviderConnection = JsonRecord & {
  id?: string;
  provider?: string;
  accessToken?: string;
  apiKey?: string;
  providerSpecificData?: JsonRecord;
  projectId?: string;
  email?: string;
};

/**
 * Single source of truth for which providers have a `getUsageForProvider`
 * implementation. Consumers like `genericQuotaFetcher.ts` reference this so
 * the registration list can't drift from the switch statement below.
 *
 * If you add a new provider to the switch, add it here too.
 */
export const USAGE_FETCHER_PROVIDERS = [
  "github",
  "antigravity",
  "agy",
  "gemini-cli",
  "gemini_cli",
  "gcli",
  "claude",
  "codex",
  "cursor",
  "kiro",
  "amazon-q",
  "kimi-coding",
  "kimi-coding-apikey",
  "qoder",
  "glm",
  "glm-cn",
  "zai",
  "glmt",
  "opencode-go",
  "ollama-cloud",
  "minimax",
  "minimax-cn",
  "crof",
  "bailian-coding-plan",
  "qwen-cloud-token-plan",
  "nanogpt",
  "deepseek",
  "opencode",
  "opencode-zen",
  "xiaomi-mimo",
  "xai",
  "xai-oauth",
  "xao",
  "grok-cli",
  "vertex",
  "vertex-partner",
  "codebuddy-cn",
  "openrouter",
  // PromptQL playground credits (data.pro.ql.app getCreditSummary)
  "promptql",
  "pql",
  // HyperAgent billing usage (creditBlocks USD)
  "hyperagent",
  "ha",
  // Firecrawl team credits (GET /v2/team/credit-usage)
  "firecrawl",
  // Volcano Ark Plan subscriptions (agent-plan / coding-plan)
  "volcengine-agent-plan",
  "volcengine-coding-plan",
  // Command Code credits + 5h/weekly windows (GET /alpha/billing/credits)
  "command-code",
  "conol-web",
  "cnl",
  // AgentRouter (New-API) console balance (GET /api/user/self)
  "agentrouter",
  // NOTE: "inferx" is dispatched below but intentionally NOT listed here — this
  // list registers quota-preflight / strict-zero-cost routing fetchers, and the
  // InferX credit balance is informational-only (Provider Limits dashboard).
  // The other direct caller, src/lib/quota/saturationSignals.ts, short-circuits
  // InferX to 0 saturation so the balance never reaches headroom / fairShare.
  //
  // "kilocode" is likewise dispatched below but intentionally NOT listed here for
  // the same reason: its OAuth credit balance is informational-only, and Kilo also
  // serves free/anonymous models, so a $0 balance must never gate routing.
  // saturationSignals.ts short-circuits kilocode to 0 saturation too.
  //
  // "mistral" is likewise dispatched below but intentionally NOT listed here: its
  // Vibe / API Studio monthly budget is strictly informational-only and must never
  // register a preflight genericQuotaFetcher (a PAYG org keeps serving past 100%).
  // saturationSignals.ts short-circuits mistral to 0 saturation as well.
  //
  // "gemini" (Google AI Studio) is likewise dispatched below for Provider Limits
  // usage visibility only (self-tracked RPM/TPM/RPD from local usage_history) and
  // intentionally NOT listed here so it never registers a quota-preflight fetcher.
] as const;

export type UsageFetcherProvider = (typeof USAGE_FETCHER_PROVIDERS)[number];

/**
 * Get usage data for a provider connection
 * @param {Object} connection - Provider connection with accessToken
 * @returns {Promise<unknown>} Usage data with quotas
 */
export async function getUsageForProvider(
  connection: UsageProviderConnection,
  options: {
    forceRefresh?: boolean;
    model?: string;
    now?: Date | number | string;
    nowMs?: number;
  } = {}
) {
  const { id, provider, accessToken, apiKey, providerSpecificData, projectId, email } = connection;

  switch (provider) {
    case "github":
      return await getGitHubUsage(accessToken, providerSpecificData);
    case "antigravity":
    case "agy":
      return await getAntigravityUsage(
        provider,
        accessToken,
        providerSpecificData,
        projectId,
        id,
        options
      );
    case "gemini-cli":
    case "gemini_cli":
    case "gcli":
      return await fetchGeminiCliUsage(connection, options);
    case "claude":
      return await getClaudeUsage(accessToken);
    case "codex":
      return await getCodexUsage(accessToken, providerSpecificData);
    case "cursor":
      return await getCursorUsage(accessToken || "", providerSpecificData);
    case "kiro":
    case "amazon-q":
      return await getKiroUsage(accessToken, providerSpecificData);
    case "vertex":
    case "vertex-partner":
      return await getVertexUsage(id || "", provider);
    case "kimi-coding":
    case "kimi-coding-apikey":
      return await getKimiUsage(accessToken, apiKey, providerSpecificData);
    case "qoder":
      // Qoder PATs live in `apiKey` (decrypted) or `providerSpecificData.qoderPat`,
      // never in `accessToken`.
      return await getQoderUsage(apiKey, providerSpecificData);
    case "glm":
    case "glm-cn":
    case "zai":
    case "glmt":
      return await getGlmUsage(apiKey || "", {
        ...(providerSpecificData || {}),
        ...(provider === "glm-cn" ? { apiRegion: "china" } : {}),
      });
    case "opencode-go":
      return await getOpenCodeGoUsage(apiKey || "", providerSpecificData);
    case "ollama-cloud":
      return await getOllamaCloudUsage(providerSpecificData);
    case "minimax":
    case "minimax-cn":
      return await getMiniMaxUsage(apiKey || "", provider);
    case "crof":
      return await getCrofUsage(apiKey || "");
    case "bailian-coding-plan":
      return await getBailianCodingPlanUsage(id || "", apiKey || "", providerSpecificData);
    case "qwen-cloud-token-plan":
      return await getQwenTokenPlanUsage(id || "", apiKey || "", providerSpecificData);
    case "nanogpt":
      return await getNanoGptUsage(apiKey || "");
    case "deepseek":
      return await getDeepseekUsage(id || "", apiKey || "");
    case "openrouter":
      return await getOpenrouterUsage(id || "", apiKey || "", providerSpecificData);
    case "opencode":
    case "opencode-zen":
      return await getOpencodeUsage(id || "", apiKey || "");
    case "xiaomi-mimo":
      return await getXiaomiMimoUsage(id || "");
    case "xai":
      return await getXaiUsage(id || "");
    case "xai-oauth":
    case "xao":
      return await getXaiOauthUsage(id || "", accessToken, connection);
    case "grok-cli":
      return await getGrokCliUsage(accessToken);
    case "codebuddy-cn":
      return await getCodeBuddyCnUsage(accessToken, apiKey, providerSpecificData);
    case "promptql":
    case "pql":
      // DDN lux JWTs carry projectId only in JWT aud; connection.projectId may be set by sync.
      return await getPromptQlUsage(apiKey || accessToken, providerSpecificData, projectId);
    case "adobe-firefly":
    case "firefly":
      // Cookie or IMS JWT in apiKey/accessToken → GET firefly.adobe.io/v1/credits/balance
      return await getAdobeFireflyUsage(apiKey, accessToken, providerSpecificData);
    case "hyperagent":
    case "ha":
      return await getHyperAgentUsage(apiKey || accessToken, providerSpecificData);
    case "firecrawl":
      return await getFirecrawlUsage(id || "", apiKey, connection);
    case "volcengine-agent-plan":
    case "volcengine-coding-plan":
      return await getVolcenginePlanUsage(apiKey || "", provider, providerSpecificData);
    case "command-code":
      return await getCommandCodeUsage(apiKey || accessToken || "");
    case "conol-web":
    case "cnl":
      return await getConolUsage(apiKey || accessToken, providerSpecificData);
    case "agentrouter":
      return await getAgentrouterUsage(id, connection);
    case "inferx":
      return await getInferxUsage(connection);
    case "kilocode":
      // Kilo Code OAuth credit balance (informational-only; not in the routing
      // list above — Kilo also serves free/anonymous models, so a $0 balance must
      // never disqualify the connection). correctness: see saturationSignals.ts.
      return await getKilocodeUsage(connection);
    case "mistral":
    case "mistral-vibe":
      // Mistral billing budget (informational-only; not in the routing list above).
      return await getMistralUsage(connection, options);
    case "gemini":
      // Google AI Studio self-tracked RPM/TPM/RPD usage (visibility-only; not in
      // the routing list above).
      return await getGeminiAiStudioUsage(id || "", connection, options);
    default:
      // InferX via an OpenAI-compatible node (dynamic `openai-compatible-*` id).
      if (isInferxUsageConnection(connection)) return await getInferxUsage(connection);
      return { message: `Usage API not implemented for ${provider}` };
  }
}

export const __testing = {
  parseResetTime,
  parseQoderUserStatusUsage,
  formatGitHubQuotaSnapshot,
  inferGitHubPlanName,
  getAntigravityPlanLabel,
  extractCodeAssistSubscriptionTier,
  extractCodeAssistOnboardTierId,
  getMiniMaxPlanLabel,
  inferMiniMaxPlanLabelFromTotals,
  getOpencodeUsage,
  getClaudePlanLabel,
  createQuotaFromUsage,
  getMiniMaxQuotaResetAt,
  isMiniMaxTextQuotaModel,
  getMiniMaxSessionTotal,
  getMiniMaxWeeklyTotal,
  createMiniMaxQuotaFromCount,
  createMiniMaxQuotaFromPercent,
  getMiniMaxRemainingPercent,
  getMiniMaxUsage,
  getXiaomiMimoUsage,
  getXaiUsage,
  getXaiOauthUsage,
  getFirecrawlUsage,
  getCommandCodeUsage,
  getVertexUsage,
  getGeminiAiStudioUsage,
  getMiniMaxAuthErrorMessage,
  getMiniMaxErrorSummary,
  mapCodeAssistSubscriptionToPlanLabel,
  mapCodeAssistTierIdToLabel,
  mapSubscriptionTierStringToPlanLabel,
  toDisplayLabel,
  getKiroUsage,
  fetchGeminiCliUsage,
  getGeminiCliUsage,
  parseGeminiCliQuotaResponse,
};
