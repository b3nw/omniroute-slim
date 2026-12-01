import type { ProviderErrorRuleMatch } from "../../config/providerErrorRules.ts";
import { isNonRetryableCloudflareError } from "./nonRetryableUpstream.ts";

export type RuleRetryHintProvenance = "header" | "google_rpc_retry_info" | "body";

export interface RuleRetryHintCandidate {
  retryAfterMs: number;
  provenance: RuleRetryHintProvenance;
}

export interface ResolvedProviderRuleCooldown {
  cooldownMs: number | undefined;
  /** True only when an upstream retry hint actually determined `cooldownMs`. */
  usedUpstreamRetryHint: boolean;
  retryHintSource?: RuleRetryHintProvenance;
}

/**
 * Filter out catch-all operator defaults on non-retryable Cloudflare 403s
 * (error 1010 / browser_signature_banned / retryable:false) so the immediate
 * zero-cooldown guard takes precedence. Explicit operator rules still win.
 */
export function filterNonRetryableCloudflareDefault(
  status: number,
  errorStr: string,
  match: ProviderErrorRuleMatch | null
): ProviderErrorRuleMatch | null {
  if (status === 403 && match?.fromOperatorDefault && isNonRetryableCloudflareError(errorStr)) {
    return null;
  }
  return match;
}

/**
 * Catch-all defaults yield to a longer upstream retry hint; explicit rules
 * keep their exact cooldown and never claim `usedUpstreamRetryHint`.
 */
export function resolveProviderRuleCooldown(
  match: ProviderErrorRuleMatch | null,
  getUpstreamRetryHint: () => RuleRetryHintCandidate | null
): ResolvedProviderRuleCooldown {
  const configured = match?.cooldownMs;
  if (configured === undefined) {
    return { cooldownMs: undefined, usedUpstreamRetryHint: false };
  }
  if (match?.fromOperatorDefault) {
    const hint = getUpstreamRetryHint();
    if (hint && hint.retryAfterMs > configured) {
      return {
        cooldownMs: hint.retryAfterMs,
        usedUpstreamRetryHint: true,
        retryHintSource: hint.provenance,
      };
    }
  }
  return { cooldownMs: configured, usedUpstreamRetryHint: false };
}

export function buildRuleScopedFallback(
  match: ProviderErrorRuleMatch,
  scaled: { cooldownMs: number; baseCooldownMs: number; newBackoffLevel: number },
  getUpstreamRetryHint: () => RuleRetryHintCandidate | null
) {
  const resolved = resolveProviderRuleCooldown(match, getUpstreamRetryHint);
  const cooldownMs = resolved.cooldownMs;
  return {
    shouldFallback: true,
    cooldownMs: cooldownMs ?? scaled.cooldownMs,
    baseCooldownMs: cooldownMs ?? scaled.baseCooldownMs,
    configuredCooldownMs: cooldownMs,
    newBackoffLevel: cooldownMs !== undefined ? 0 : scaled.newBackoffLevel,
    usedUpstreamRetryHint: resolved.usedUpstreamRetryHint,
    ...(resolved.retryHintSource ? { retryHintSource: resolved.retryHintSource } : {}),
    reason: match.reason,
    ruleScope: match.scope,
  };
}

export function applyProviderMatchToRetryable<
  T extends {
    shouldFallback: boolean;
    cooldownMs: number;
    retryHintSource?: RuleRetryHintProvenance;
  },
>(
  fallback: T,
  match: ProviderErrorRuleMatch | null,
  ruleScope: "model" | "provider" | "connection" | undefined,
  getUpstreamRetryHint: () => RuleRetryHintCandidate | null
) {
  const resolved = resolveProviderRuleCooldown(match, getUpstreamRetryHint);
  if (resolved.cooldownMs !== undefined && resolved.cooldownMs >= 0) {
    const { retryHintSource: _droppedHintSource, ...rest } = fallback;
    void _droppedHintSource;
    return {
      ...rest,
      cooldownMs: resolved.cooldownMs,
      baseCooldownMs: resolved.cooldownMs,
      configuredCooldownMs: resolved.cooldownMs,
      newBackoffLevel: 0,
      usedUpstreamRetryHint: resolved.usedUpstreamRetryHint,
      ...(resolved.retryHintSource ? { retryHintSource: resolved.retryHintSource } : {}),
      ruleScope,
    };
  }
  return { ...fallback, ruleScope };
}
