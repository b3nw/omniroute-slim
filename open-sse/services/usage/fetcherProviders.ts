/**
 * usage/fetcherProviders.ts — the registration list of providers that have a
 * `getUsageForProvider` implementation.
 *
 * Extracted from services/usage.ts (god-file decomposition) so that consumers which only
 * need to know *whether* a provider has a wired fetcher can read the list without pulling
 * in the dispatcher and its ~490-module fetcher graph (DB, sockets, child_process). The
 * provider-plugin manifest (`config/providerPluginManifest.ts`) is one such consumer: it
 * is a JSON-safe config module served over HTTP and must stay a light leaf. Pure data —
 * no imports, no module state — so it cannot introduce a cycle. Behavior-preserving move;
 * `services/usage.ts` re-exports both the value and the derived type, so every existing
 * import path (`services/usage.ts`) keeps working unchanged.
 */

/**
 * Single source of truth for which providers have a `getUsageForProvider`
 * implementation. Consumers like `genericQuotaFetcher.ts` and the provider-plugin
 * manifest reference this so the registration list can't drift from the dispatcher's
 * switch statement.
 *
 * If you add a new provider to the switch in `services/usage.ts`, add it here too.
 */
export const USAGE_FETCHER_PROVIDERS = [
  "github",
  "antigravity",
  "agy",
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
  // InferX tenant billing summary (session cookie, informational credit balance).
  // Deliberately not mirrored into services/usage.ts USAGE_FETCHER_PROVIDERS, which
  // also wires quota-preflight routing — InferX must stay out of routing decisions.
  "inferx",
  // Kilo Code OAuth credit balance (GET api.kilo.ai/api/profile/balance). Informational
  // only for the same reason as inferx — Kilo also serves free/anonymous models, so a
  // $0 balance must never gate routing. Dispatched in services/usage.ts but not in its
  // USAGE_FETCHER_PROVIDERS.
  "kilocode",
  // Mistral Vibe / API Studio monthly budget (GET api.mistral.ai/v1/billing/budget +
  // /subscription). Informational only for the same reason as inferx/kilocode: dispatched
  // in services/usage.ts but not in its USAGE_FETCHER_PROVIDERS, so it never registers a
  // quota-preflight fetcher. `mistral-vibe` (#57) reads the same budget with its Vibe key.
  "mistral",
  "mistral-vibe",
  // Google AI Studio self-tracked RPM/TPM/RPD usage (local usage_history vs
  // geminiRateLimits.json). Visibility-only for Provider Limits: dispatched in
  // services/usage.ts but intentionally not in its USAGE_FETCHER_PROVIDERS.
  "gemini",
] as const;

export type UsageFetcherProvider = (typeof USAGE_FETCHER_PROVIDERS)[number];
