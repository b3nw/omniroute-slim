import { describeUpstreamFailure } from "@/shared/utils/upstreamError";
import { getProviderConnectionById, updateProviderConnection } from "@/lib/db/providers";
import {
  toProviderConnection,
  type ProviderConnectionView,
} from "@/lib/db/providers/lazyConnectionView";
import { COOLDOWN_MS, RateLimitReason } from "@omniroute/open-sse/config/constants.ts";
import {
  hasOperatorRuleForProvider,
  honorsRuleLockScope,
} from "@omniroute/open-sse/config/providerErrorRules.ts";
import {
  cooldownUntilMs,
  getUnavailableUntil,
  recordModelLockoutFailure,
  retryHintBypassesMaxCooldownMs,
  type ProviderProfile,
  type RetryHintProvenance,
} from "@omniroute/open-sse/services/accountFallback.ts";
import { persistAntigravityFamilyCooldownIfQuota } from "@omniroute/open-sse/services/antigravityFamilyCooldown.ts";
import * as log from "../utils/logger";

export interface RuleScopeFallbackResult {
  shouldFallback: boolean;
  cooldownMs: number;
  baseCooldownMs?: number;
  configuredCooldownMs?: number;
  newBackoffLevel?: number;
  usedUpstreamRetryHint?: boolean;
  retryHintSource?: RetryHintProvenance;
  quotaResetHintMs?: number;
  reason?: string;
  permanent?: boolean;
  creditsExhausted?: boolean;
  ruleScope?: "model" | "provider" | "connection";
}

export interface ApplyRuleScopedCooldownParams {
  connectionId: string;
  provider: string | null;
  model: string | null;
  status: number;
  errorText: string;
  backoffLevel: number;
  disableCooling: boolean;
  connections: ProviderConnectionView[];
  effectiveProviderProfile: ProviderProfile | null;
  maxModelLockoutCooldownMs: number;
  fallbackResult: RuleScopeFallbackResult;
}

/**
 * Resolve the exact cooldown (ms) forwarded to `recordModelLockoutFailure`:
 *   1. An authoritative upstream retry hint when it actually determined `cooldownMs`.
 *   2. An explicit operator/provider rule `configuredCooldownMs` (> 0).
 *   3. Otherwise any `quotaResetHintMs` (or null to use backoff scaling).
 */
export function resolveExactModelLockCooldownMs(
  fallbackResult: Pick<
    RuleScopeFallbackResult,
    "usedUpstreamRetryHint" | "cooldownMs" | "configuredCooldownMs" | "quotaResetHintMs"
  >
): number | null {
  if (fallbackResult.usedUpstreamRetryHint === true) {
    return fallbackResult.cooldownMs;
  }
  if (
    typeof fallbackResult.configuredCooldownMs === "number" &&
    fallbackResult.configuredCooldownMs > 0
  ) {
    return fallbackResult.configuredCooldownMs;
  }
  return fallbackResult.quotaResetHintMs ?? null;
}

function isTerminalConnection(connection: ProviderConnectionView): boolean {
  const status =
    typeof connection.testStatus === "string" ? connection.testStatus.trim().toLowerCase() : "";
  return status === "credits_exhausted" || status === "banned" || status === "expired";
}

function resolveRuleModelLockReason(status: number, reason: string | undefined): string {
  if (status === 403 && (!reason || reason === RateLimitReason.AUTH_ERROR)) {
    return "forbidden";
  }
  if (status === 404) return "not_found";
  if (reason === RateLimitReason.QUOTA_EXHAUSTED) return "quota_exhausted";
  if (reason === RateLimitReason.RATE_LIMIT_EXCEEDED) return "rate_limited";
  return reason || "server_error";
}

async function applyProviderSiblingCooldowns(params: {
  connectionId: string;
  provider: string;
  connections: ProviderConnectionView[];
  status: number;
  cooldownMs: number;
  reason: string;
  lastError: string;
}): Promise<number> {
  const { connectionId, provider, connections, status, cooldownMs, reason, lastError } = params;
  let cooledCount = 0;
  for (const candidate of connections) {
    if (!candidate.id || candidate.id === connectionId) continue;
    try {
      const fresh = toProviderConnection(await getProviderConnectionById(candidate.id));
      if (!fresh.id || fresh.isActive === false) continue;
      if (isTerminalConnection(fresh)) continue;
      const psd = (fresh.providerSpecificData as Record<string, unknown> | undefined) || {};
      if (psd.disableCooling === true) continue;
      const targetUntilMs = Date.now() + cooldownMs;
      const existingUntilMs = cooldownUntilMs(fresh.rateLimitedUntil);
      if (Number.isFinite(existingUntilMs) && existingUntilMs >= targetUntilMs) continue;
      await updateProviderConnection(fresh.id, {
        lastErrorType: reason,
        lastError,
        lastErrorAt: new Date().toISOString(),
        errorCode: status,
        rateLimitedUntil: new Date(targetUntilMs).toISOString(),
        testStatus: "unavailable",
      });
      cooledCount += 1;
    } catch (err) {
      log.warn(
        "AUTH",
        `Provider-scoped sibling cooldown skipped for ${provider}:${candidate.id.slice(0, 8)}: ${(err as Error).message}`
      );
    }
  }
  return cooledCount;
}

/**
 * Honor `fallbackResult.ruleScope` ("connection" | "model" | "provider") for
 * providers that opt into rule-scoped locking (agentrouter allowlist or any
 * provider with operator rules / catch-all defaults). Returns null when no
 * rule-scoped override applies so `markAccountUnavailable` continues normally.
 */
export async function applyRuleScopedCooldown(
  params: ApplyRuleScopedCooldownParams
): Promise<{ shouldFallback: boolean; cooldownMs: number } | null> {
  const {
    connectionId,
    provider,
    model,
    status,
    errorText,
    backoffLevel,
    disableCooling,
    connections,
    effectiveProviderProfile,
    maxModelLockoutCooldownMs,
    fallbackResult,
  } = params;
  const ruleScope = fallbackResult.ruleScope;
  if (
    !provider ||
    !ruleScope ||
    fallbackResult.shouldFallback === false ||
    !honorsRuleLockScope(provider) ||
    fallbackResult.permanent ||
    fallbackResult.creditsExhausted
  ) {
    return null;
  }

  if (ruleScope === "model") {
    if (!model || model.trim().length === 0) return null;
    const reason = resolveRuleModelLockReason(status, fallbackResult.reason);
    if (fallbackResult.configuredCooldownMs === 0) {
      await updateProviderConnection(connectionId, {
        lastErrorType: reason,
        lastError: `Model ${model} ${reason}`,
        lastErrorAt: new Date().toISOString(),
        errorCode: status,
      }).catch(() => {});
      return { shouldFallback: true, cooldownMs: 0 };
    }
    const hasOperatorConfig = hasOperatorRuleForProvider(provider);
    const exactCooldownMs = resolveExactModelLockCooldownMs(fallbackResult);
    const effectiveMaxCooldownMs =
      hasOperatorConfig &&
      typeof fallbackResult.configuredCooldownMs === "number" &&
      fallbackResult.configuredCooldownMs > 0
        ? Math.max(maxModelLockoutCooldownMs, fallbackResult.configuredCooldownMs)
        : maxModelLockoutCooldownMs;
    const lockout = recordModelLockoutFailure(
      provider,
      connectionId,
      model,
      reason,
      status,
      fallbackResult.baseCooldownMs ??
        effectiveProviderProfile?.baseCooldownMs ??
        COOLDOWN_MS.serviceUnavailable,
      effectiveProviderProfile,
      {
        exactCooldownMs,
        maxCooldownMs: effectiveMaxCooldownMs,
        scope: provider === "antigravity" || hasOperatorConfig ? "exact" : undefined,
        exactCooldownIsUpstreamReset: retryHintBypassesMaxCooldownMs(
          fallbackResult.retryHintSource
        ),
      }
    );
    await updateProviderConnection(connectionId, {
      lastErrorType: reason,
      lastError: `Model ${model} ${reason}`,
      lastErrorAt: new Date().toISOString(),
      errorCode: status,
    }).catch(() => {});
    log.info(
      "AUTH",
      `Model-scoped cooldown for ${provider}:${model} — ${status} ${reason} ${Math.ceil(lockout.cooldownMs / 1000)}s (rule scope=model, connection stays active)`
    );
    if (provider === "antigravity" && !hasOperatorConfig) {
      persistAntigravityFamilyCooldownIfQuota({
        provider,
        connectionId,
        model,
        cooldownMs: lockout.cooldownMs,
        reason,
      });
    }
    return { shouldFallback: true, cooldownMs: lockout.cooldownMs };
  }

  const isExplicitZero = fallbackResult.configuredCooldownMs === 0;
  const scopedCooldownMs = isExplicitZero
    ? 0
    : fallbackResult.cooldownMs > 0
      ? fallbackResult.cooldownMs
      : COOLDOWN_MS.rateLimit;
  const reason = fallbackResult.reason || RateLimitReason.QUOTA_EXHAUSTED;
  const lastError =
    reason === RateLimitReason.QUOTA_EXHAUSTED
      ? `Account quota exhausted (${provider})`
      : describeUpstreamFailure(errorText) || `Error cooldown (${provider})`;

  if (ruleScope === "connection") {
    if (disableCooling) return null;
    if (scopedCooldownMs === 0) {
      await updateProviderConnection(connectionId, {
        lastErrorType: reason,
        lastError,
        lastErrorAt: new Date().toISOString(),
        errorCode: status,
        backoffLevel: fallbackResult.newBackoffLevel ?? backoffLevel,
      });
      return { shouldFallback: true, cooldownMs: 0 };
    }
    await updateProviderConnection(connectionId, {
      lastErrorType: reason,
      lastError,
      lastErrorAt: new Date().toISOString(),
      errorCode: status,
      backoffLevel: fallbackResult.newBackoffLevel ?? backoffLevel,
      rateLimitedUntil: getUnavailableUntil(scopedCooldownMs),
      testStatus: "unavailable",
    });
    log.info(
      "AUTH",
      `Connection-scoped cooldown for ${provider}:${connectionId.slice(0, 8)} — ${status} ${reason} ${Math.ceil(scopedCooldownMs / 1000)}s (rule scope=connection, overrides per-model lockout)`
    );
    return { shouldFallback: true, cooldownMs: scopedCooldownMs };
  }

  if (scopedCooldownMs === 0) {
    await updateProviderConnection(connectionId, {
      lastErrorType: reason,
      lastError,
      lastErrorAt: new Date().toISOString(),
      errorCode: status,
      backoffLevel: fallbackResult.newBackoffLevel ?? backoffLevel,
    });
    return { shouldFallback: true, cooldownMs: 0 };
  }

  if (!disableCooling) {
    await updateProviderConnection(connectionId, {
      lastErrorType: reason,
      lastError,
      lastErrorAt: new Date().toISOString(),
      errorCode: status,
      backoffLevel: fallbackResult.newBackoffLevel ?? backoffLevel,
      rateLimitedUntil: getUnavailableUntil(scopedCooldownMs),
      testStatus: "unavailable",
    });
  }
  const cooledSiblings = await applyProviderSiblingCooldowns({
    connectionId,
    provider,
    connections,
    status,
    cooldownMs: scopedCooldownMs,
    reason,
    lastError: `Provider-wide cooldown (${provider}): ${lastError}`,
  });
  log.info(
    "AUTH",
    `Provider-scoped cooldown for ${provider}:${connectionId.slice(0, 8)} — ${status} ${reason} ${Math.ceil(scopedCooldownMs / 1000)}s (cooled ${cooledSiblings} sibling(s))`
  );
  return { shouldFallback: true, cooldownMs: scopedCooldownMs };
}
