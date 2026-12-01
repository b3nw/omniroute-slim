/**
 * Usage Stats — extracted from usageDb.js (T-15)
 *
 * Aggregates usage data into stats for the dashboard:
 * totals, by provider/model/account/apiKey, 10-minute buckets.
 *
 * @module lib/usage/usageStats
 */

import { getDbInstance } from "../db/core";
import { getApiKeys } from "../db/apiKeys";
import { getPendingRequests } from "./usageHistory";
import { getAccountDisplayName } from "@/lib/display/names";
import { calculateCost } from "./costCalculator";
import { getRawDataCutoffDate, isAggregationEnabled } from "./aggregateHistory";
import { toNumber } from "@/shared/utils/numeric";

type JsonRecord = Record<string, unknown>;
type UsageBucket = {
  requests: number;
  promptTokens: number;
  completionTokens: number;
  cachedInputTokens: number | null;
  cachedInputTokensComplete: boolean;
  cost: number;
};

type UsageBreakdown = UsageBucket & {
  rawModel?: string;
  provider?: string;
  lastUsed?: string;
  connectionId?: string;
  accountName?: string;
  apiKeyId?: string | null;
  apiKeyName?: string;
  historicalApiKeyNames?: string[];
};

type ActiveRequest = {
  model: string;
  provider: string;
  account: string;
  count: number;
};

function asRecord(value: unknown): JsonRecord {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonRecord) : {};
}

function toStringOrEmpty(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function buildUsageSourceSql(aggregationEnabled: boolean) {
  if (!aggregationEnabled) {
    return `
      SELECT
        provider,
        model,
        timestamp,
        connection_id,
        api_key_id,
        api_key_name,
        COALESCE(tokens_input, 0) as tokens_input,
        COALESCE(tokens_output, 0) as tokens_output,
        COALESCE(tokens_cache_read, 0) as tokens_cache_read,
        COALESCE(tokens_cache_creation, 0) as tokens_cache_creation,
        COALESCE(tokens_reasoning, 0) as tokens_reasoning,
        COALESCE(tokens_input, 0) as cost_tokens_input,
        COALESCE(tokens_output, 0) as cost_tokens_output,
        COALESCE(tokens_cache_read, 0) as cost_tokens_cache_read,
        COALESCE(tokens_cache_creation, 0) as cost_tokens_cache_creation,
        COALESCE(tokens_reasoning, 0) as cost_tokens_reasoning,
        0.0 as stored_cost,
        COALESCE(service_tier, 'standard') as service_tier,
        0 as cached_input_unknown_requests,
        1 as request_count
      FROM usage_history
    `;
  }

  return `
    SELECT
      provider,
      model,
      timestamp,
      connection_id,
      api_key_id,
      api_key_name,
      COALESCE(tokens_input, 0) as tokens_input,
      COALESCE(tokens_output, 0) as tokens_output,
      COALESCE(tokens_cache_read, 0) as tokens_cache_read,
      COALESCE(tokens_cache_creation, 0) as tokens_cache_creation,
      COALESCE(tokens_reasoning, 0) as tokens_reasoning,
      COALESCE(tokens_input, 0) as cost_tokens_input,
      COALESCE(tokens_output, 0) as cost_tokens_output,
      COALESCE(tokens_cache_read, 0) as cost_tokens_cache_read,
      COALESCE(tokens_cache_creation, 0) as cost_tokens_cache_creation,
      COALESCE(tokens_reasoning, 0) as cost_tokens_reasoning,
      0.0 as stored_cost,
      COALESCE(service_tier, 'standard') as service_tier,
      0 as cached_input_unknown_requests,
      1 as request_count
    FROM usage_history
    WHERE DATE(timestamp) >= ?

    UNION ALL

    SELECT
      provider,
      model,
      date || 'T12:00:00.000Z' as timestamp,
      NULL as connection_id,
      NULL as api_key_id,
      NULL as api_key_name,
      COALESCE(total_input_tokens, 0) as tokens_input,
      COALESCE(total_output_tokens, 0) as tokens_output,
      total_cache_read_tokens as tokens_cache_read,
      0 as tokens_cache_creation,
      0 as tokens_reasoning,
      0 as cost_tokens_input,
      0 as cost_tokens_output,
      0 as cost_tokens_cache_read,
      0 as cost_tokens_cache_creation,
      0 as cost_tokens_reasoning,
      COALESCE(total_cost, 0.0) as stored_cost,
      'standard' as service_tier,
      CASE WHEN total_cache_read_tokens IS NULL THEN COALESCE(total_requests, 0) ELSE 0 END as cached_input_unknown_requests,
      COALESCE(total_requests, 0) as request_count
    FROM daily_usage_summary
    WHERE date < ?
  `;
}

const AGGREGATE_FIELDS = `
  SUM(request_count) as request_count,
  SUM(cached_input_unknown_requests) as cached_input_unknown_requests,
  COALESCE(SUM(tokens_input), 0) as tokens_input,
  COALESCE(SUM(tokens_output), 0) as tokens_output,
  SUM(tokens_cache_read) as tokens_cache_read,
  COALESCE(SUM(tokens_cache_creation), 0) as tokens_cache_creation,
  COALESCE(SUM(tokens_reasoning), 0) as tokens_reasoning,
  COALESCE(SUM(cost_tokens_input), 0) as cost_tokens_input,
  COALESCE(SUM(cost_tokens_output), 0) as cost_tokens_output,
  COALESCE(SUM(cost_tokens_cache_read), 0) as cost_tokens_cache_read,
  COALESCE(SUM(cost_tokens_cache_creation), 0) as cost_tokens_cache_creation,
  COALESCE(SUM(cost_tokens_reasoning), 0) as cost_tokens_reasoning,
  COALESCE(SUM(stored_cost), 0.0) as stored_cost,
  MAX(timestamp) as last_used
`;

async function calculateAggregateCost(row: JsonRecord): Promise<number> {
  const provider = toStringOrEmpty(row.provider) || "unknown";
  const model = toStringOrEmpty(row.model) || "unknown";
  const serviceTier = toStringOrEmpty(row.service_tier) || "standard";
  const storedCost = toNumber(row.stored_cost);
  const calculatedCost = await calculateCost(
    provider,
    model,
    {
      input: toNumber(row.cost_tokens_input ?? row.tokens_input),
      output: toNumber(row.cost_tokens_output ?? row.tokens_output),
      cacheRead: toNumber(row.cost_tokens_cache_read ?? row.tokens_cache_read),
      cacheCreation: toNumber(row.cost_tokens_cache_creation ?? row.tokens_cache_creation),
      reasoning: toNumber(row.cost_tokens_reasoning ?? row.tokens_reasoning),
    },
    { provider, serviceTier, flatRateAsZero: true }
  );
  return storedCost + calculatedCost;
}

function addUsage(
  bucket: UsageBucket,
  requests: number,
  promptTokens: number,
  completionTokens: number,
  cost: number,
  cachedInputTokens: number | null,
  cachedInputTokensComplete = true
) {
  bucket.requests += requests;
  bucket.promptTokens += promptTokens;
  bucket.completionTokens += completionTokens;
  bucket.cost += cost;
  if (cachedInputTokens !== null)
    bucket.cachedInputTokens = (bucket.cachedInputTokens ?? 0) + cachedInputTokens;
  bucket.cachedInputTokensComplete &&= cachedInputTokensComplete;
}

/** A NULL cache-read sum comes from archives that retained no cache-read count. */
function readCachedInputTokens(row: JsonRecord): number | null {
  return row.tokens_cache_read == null ? null : toNumber(row.tokens_cache_read);
}

function emptyUsage(): UsageBucket {
  return {
    requests: 0,
    promptTokens: 0,
    completionTokens: 0,
    cachedInputTokens: null,
    cachedInputTokensComplete: true,
    cost: 0,
  };
}

function getApiKeyStatsKey(apiKeyId: string | null, apiKeyName: string | null): string {
  return apiKeyId ? `id:${apiKeyId}` : `name:${apiKeyName || "unknown"}`;
}

/**
 * Sum of all token columns recorded for one provider connection in the current
 * UTC calendar month. Powers SELF-TRACKED provider quotas (e.g. Xiaomi MiMo
 * Token Plan), where the upstream exposes no API-key usage endpoint — OmniRoute
 * counts the tokens it routed and compares against the known monthly limit.
 * Only reflects traffic that went THROUGH OmniRoute (not the provider's panel).
 */
export function getMonthlyProviderTokensForConnection(
  provider: string,
  connectionId: string
): number {
  if (!provider || !connectionId) return 0;
  const db = getDbInstance();
  const now = new Date();
  const monthStartIso = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)
  ).toISOString();
  const row = db
    .prepare(
      `SELECT COALESCE(SUM(tokens_input), 0)
            + COALESCE(SUM(tokens_output), 0)
            + COALESCE(SUM(tokens_cache_read), 0)
            + COALESCE(SUM(tokens_cache_creation), 0)
            + COALESCE(SUM(tokens_reasoning), 0) AS total
       FROM usage_history
       WHERE provider = ? AND connection_id = ? AND timestamp >= ?`
    )
    .get(provider, connectionId, monthStartIso) as { total?: number } | undefined;
  return Math.max(0, Number(row?.total ?? 0));
}

export interface ConnectionModelWindowUsageRow {
  model: string;
  rpmRequests: number;
  tpmTokens: number;
  rpdRequests: number;
  oldestRpmTimestampMs: number | null;
  oldestTpmTimestampMs: number | null;
}

/**
 * Per-raw-model RPM/TPM (60s rolling window) and RPD (UTC day window) usage
 * counts for a single `(provider, connectionId)` from `usage_history`.
 *
 * Powers self-tracked rate-limit usage cards (e.g. Google AI Studio) where the
 * caller aggregates rows by canonical model ID after normalizing prefixes/suffixes.
 *
 * TPM sums prompt tokens (`COALESCE(tokens_input, 0)`) only — matching Google AI
 * Studio's prompt-token TPM definition without double-counting cached prompt
 * tokens (already included in `tokens_input`) or mixing in completion/reasoning
 * tokens. Also returns the earliest contributing sample timestamps in the 60s
 * rolling window so callers can derive exact sample-expiry `resetAt` values.
 * RPM/RPD sum `request_units` (batched embedding item count, Issue #53), not rows.
 */
export function getConnectionWindowUsageByModel(
  provider: string,
  connectionId: string,
  windows: {
    minuteStartMs: number;
    dayStartMs: number;
    nowMs: number;
  }
): ConnectionModelWindowUsageRow[] {
  if (!provider || !connectionId) return [];
  const { minuteStartMs, dayStartMs, nowMs } = windows;
  if (!Number.isFinite(minuteStartMs) || !Number.isFinite(dayStartMs) || !Number.isFinite(nowMs)) {
    return [];
  }
  const db = getDbInstance();
  // Coarse index-friendly lower bound (1s buffer handles mixed ISO-8601 precision);
  // exact millisecond inclusion is enforced via SQLite's unixepoch(..., 'subsec').
  const earliestIso = new Date(Math.min(minuteStartMs, dayStartMs) - 1_000).toISOString();
  const rows = db
    .prepare(
      `SELECT
         model,
         SUM(CASE WHEN ROUND(unixepoch(timestamp, 'subsec') * 1000) BETWEEN ? AND ? THEN
           COALESCE(request_units, 1)
         ELSE 0 END) AS rpm_requests,
         COALESCE(SUM(CASE WHEN ROUND(unixepoch(timestamp, 'subsec') * 1000) BETWEEN ? AND ? THEN
           COALESCE(tokens_input, 0)
         ELSE 0 END), 0) AS tpm_tokens,
         SUM(CASE WHEN ROUND(unixepoch(timestamp, 'subsec') * 1000) BETWEEN ? AND ? THEN
           COALESCE(request_units, 1)
         ELSE 0 END) AS rpd_requests,
         MIN(CASE WHEN ROUND(unixepoch(timestamp, 'subsec') * 1000) BETWEEN ? AND ? THEN
           ROUND(unixepoch(timestamp, 'subsec') * 1000)
         ELSE NULL END) AS oldest_rpm_ts_ms,
         MIN(CASE WHEN ROUND(unixepoch(timestamp, 'subsec') * 1000) BETWEEN ? AND ?
           AND COALESCE(tokens_input, 0) > 0 THEN
           ROUND(unixepoch(timestamp, 'subsec') * 1000)
         ELSE NULL END) AS oldest_tpm_ts_ms
       FROM usage_history
       WHERE provider = ? AND connection_id = ? AND timestamp >= ?
         AND success = 1
         AND model IS NOT NULL AND TRIM(model) != ''
       GROUP BY model`
    )
    .all(
      minuteStartMs,
      nowMs,
      minuteStartMs,
      nowMs,
      dayStartMs,
      nowMs,
      minuteStartMs,
      nowMs,
      minuteStartMs,
      nowMs,
      provider,
      connectionId,
      earliestIso
    ) as Array<{
    model?: unknown;
    rpm_requests?: unknown;
    tpm_tokens?: unknown;
    rpd_requests?: unknown;
    oldest_rpm_ts_ms?: unknown;
    oldest_tpm_ts_ms?: unknown;
  }>;

  return rows
    .filter((row) => typeof row.model === "string" && row.model.trim().length > 0)
    .map((row) => {
      const oldestRpm = Number(row.oldest_rpm_ts_ms);
      const oldestTpm = Number(row.oldest_tpm_ts_ms);
      return {
        model: row.model as string,
        rpmRequests: Math.max(0, Number(row.rpm_requests ?? 0)),
        tpmTokens: Math.max(0, Number(row.tpm_tokens ?? 0)),
        rpdRequests: Math.max(0, Number(row.rpd_requests ?? 0)),
        oldestRpmTimestampMs:
          row.oldest_rpm_ts_ms !== null &&
          row.oldest_rpm_ts_ms !== undefined &&
          Number.isFinite(oldestRpm)
            ? oldestRpm
            : null,
        oldestTpmTimestampMs:
          row.oldest_tpm_ts_ms !== null &&
          row.oldest_tpm_ts_ms !== undefined &&
          Number.isFinite(oldestTpm)
            ? oldestTpm
            : null,
      };
    });
}

/**
 * Distinct raw model IDs recorded in `usage_history` for `(provider, connectionId)`,
 * ordered most-recently-used first.
 */
export function getRecentModelsForConnection(
  provider: string,
  connectionId: string,
  options: { maxTimestampMs?: number; limit?: number } = {}
): string[] {
  if (!provider || !connectionId) return [];
  const limit =
    typeof options.limit === "number" && Number.isFinite(options.limit) && options.limit > 0
      ? Math.floor(options.limit)
      : 50;
  const hasMaxTs =
    typeof options.maxTimestampMs === "number" && Number.isFinite(options.maxTimestampMs);
  const db = getDbInstance();
  const sql = hasMaxTs
    ? `SELECT model
       FROM usage_history
       WHERE provider = ? AND connection_id = ?
         AND model IS NOT NULL AND TRIM(model) != ''
         AND ROUND(unixepoch(timestamp, 'subsec') * 1000) <= ?
       GROUP BY model
       ORDER BY MAX(ROUND(unixepoch(timestamp, 'subsec') * 1000)) DESC, MAX(id) DESC
       LIMIT ?`
    : `SELECT model
       FROM usage_history
       WHERE provider = ? AND connection_id = ?
         AND model IS NOT NULL AND TRIM(model) != ''
       GROUP BY model
       ORDER BY MAX(ROUND(unixepoch(timestamp, 'subsec') * 1000)) DESC, MAX(id) DESC
       LIMIT ?`;
  const rows = (
    hasMaxTs
      ? db.prepare(sql).all(provider, connectionId, options.maxTimestampMs, limit)
      : db.prepare(sql).all(provider, connectionId, limit)
  ) as Array<{ model?: unknown }>;

  return rows
    .map((row) => (typeof row.model === "string" ? row.model : ""))
    .filter((model) => model.trim().length > 0);
}

/**
 * Total USD spend OmniRoute has recorded for a single provider connection, across all time
 * (i.e. "since the account was added" — usage_history rows only exist from first use onward).
 *
 * Sums per-model token usage from `usage_history` for the connection and prices each model via the
 * backend pricing table (`calculateCost`). Scoped to the given `provider` and to **successful**
 * requests (`success = 1`) so failed/errored calls and any cross-provider rows can't inflate the
 * total. Only reflects traffic that went THROUGH OmniRoute, not the provider's own dashboard. Used
 * to surface a "$X used since added" figure for providers that expose no native usage/quota API
 * (e.g. Vertex AI).
 */
export async function getConnectionSpendUsdSinceAdded(
  provider: string,
  connectionId: string
): Promise<{ costUsd: number; requests: number }> {
  if (!provider || !connectionId) return { costUsd: 0, requests: 0 };

  const db = getDbInstance();
  const rows = db
    .prepare(
      `SELECT model,
          COALESCE(SUM(tokens_input), 0) AS input,
          COALESCE(SUM(tokens_output), 0) AS output,
          COALESCE(SUM(tokens_cache_read), 0) AS cacheRead,
          COALESCE(SUM(tokens_cache_creation), 0) AS cacheCreation,
          COALESCE(SUM(tokens_reasoning), 0) AS reasoning,
          COUNT(*) AS requests
       FROM usage_history
       WHERE connection_id = ? AND provider = ? AND success = 1
       GROUP BY model`
    )
    .all(connectionId, provider) as Array<{
    model?: string;
    input?: number;
    output?: number;
    cacheRead?: number;
    cacheCreation?: number;
    reasoning?: number;
    requests?: number;
  }>;

  let costUsd = 0;
  let requests = 0;
  for (const row of rows) {
    requests += Math.max(0, Number(row.requests ?? 0));
    const model = typeof row.model === "string" ? row.model : "";
    const tokens = {
      input: Number(row.input ?? 0),
      output: Number(row.output ?? 0),
      cacheRead: Number(row.cacheRead ?? 0),
      cacheCreation: Number(row.cacheCreation ?? 0),
      reasoning: Number(row.reasoning ?? 0),
    };
    costUsd += await calculateCost(provider, model, tokens, {
      provider,
      model,
      flatRateAsZero: true,
    });
  }

  return { costUsd: Math.max(0, costUsd), requests };
}

/**
 * Get aggregated usage stats.
 * Uses UNION of recent raw data and older aggregated data when aggregation is enabled.
 */
export async function getUsageStats() {
  const db = getDbInstance();
  const aggregationEnabled = await isAggregationEnabled();
  const cutoffDate = aggregationEnabled ? await getRawDataCutoffDate() : null;
  const sourceSql = buildUsageSourceSql(aggregationEnabled);
  const sourceParams = aggregationEnabled && cutoffDate ? [cutoffDate, cutoffDate] : [];
  // Daily archives do not retain account/key identity; their absence limits those breakdowns.
  const archivedIdentityMissing =
    aggregationEnabled && cutoffDate
      ? !!db
          .prepare(
            "SELECT 1 FROM daily_usage_summary WHERE date < ? AND total_requests > 0 LIMIT 1"
          )
          .get(cutoffDate)
      : false;

  const { getProviderConnections } = await import("@/lib/db/providers");
  let allConnections: unknown[] = [];
  try {
    const loadedConnections = await getProviderConnections();
    allConnections = Array.isArray(loadedConnections) ? loadedConnections : [];
  } catch {}

  const connectionMap: Record<string, string> = {};
  for (const connRaw of allConnections) {
    const conn = asRecord(connRaw);
    const connectionId = toStringOrEmpty(conn.id);
    if (!connectionId) continue;
    connectionMap[connectionId] =
      toStringOrEmpty(conn.name) || toStringOrEmpty(conn.email) || connectionId;
  }

  const currentApiKeyNames = new Map<string, string>();
  try {
    const apiKeys = await getApiKeys();
    for (const apiKey of apiKeys) {
      if (typeof apiKey.id === "string" && typeof apiKey.name === "string") {
        currentApiKeyNames.set(apiKey.id, apiKey.name);
      }
    }
  } catch {
    // Stats can still be computed from usage_history when api_keys is unavailable.
  }

  const pendingRequests = getPendingRequests();

  const stats: {
    totalRequests: number;
    totalPromptTokens: number;
    totalCompletionTokens: number;
    totalCachedInputTokens: number | null;
    totalCachedInputTokensComplete: boolean;
    totalCost: number;
    byProvider: Record<string, UsageBreakdown>;
    byModel: Record<string, UsageBreakdown>;
    byAccount: Record<string, UsageBreakdown>;
    byApiKey: Record<string, UsageBreakdown>;
    last10Minutes: UsageBucket[];
    pending: ReturnType<typeof getPendingRequests>;
    activeRequests: ActiveRequest[];
  } = {
    totalRequests: 0,
    totalPromptTokens: 0,
    totalCompletionTokens: 0,
    totalCachedInputTokens: null,
    totalCachedInputTokensComplete: true,
    totalCost: 0,
    byProvider: {},
    byModel: {},
    byAccount: {},
    byApiKey: {},
    last10Minutes: [],
    pending: pendingRequests,
    activeRequests: [],
  };

  // Build active requests
  for (const [connectionId, models] of Object.entries(pendingRequests.byAccount)) {
    for (const [modelKey, count] of Object.entries(models)) {
      if (count > 0) {
        const accountName =
          connectionMap[connectionId] || getAccountDisplayName({ id: connectionId });
        const match = modelKey.match(/^(.*) \((.*)\)$/);
        stats.activeRequests.push({
          model: match ? match[1] : modelKey,
          provider: match ? match[2] : "unknown",
          account: accountName,
          count,
        });
      }
    }
  }

  // 10-minute buckets
  const now = new Date();
  const currentMinuteStart = new Date(Math.floor(now.getTime() / 60000) * 60000);

  const bucketMap: Record<number, UsageBucket> = {};
  for (let i = 0; i < 10; i++) {
    const bucketTime = new Date(currentMinuteStart.getTime() - (9 - i) * 60 * 1000);
    const bucketKey = bucketTime.getTime();
    bucketMap[bucketKey] = emptyUsage();
    stats.last10Minutes.push(bucketMap[bucketKey]);
  }

  const tenMinutesAgo = new Date(currentMinuteStart.getTime() - 9 * 60 * 1000);

  const modelRows = db
    .prepare(
      `
        WITH usage_source AS (${sourceSql})
        SELECT provider, model, service_tier, ${AGGREGATE_FIELDS}
        FROM usage_source
        GROUP BY provider, model, service_tier
      `
    )
    .all(...sourceParams) as unknown[];

  for (const rowRaw of modelRows) {
    const row = asRecord(rowRaw);
    const provider = toStringOrEmpty(row.provider) || "unknown";
    const model = toStringOrEmpty(row.model) || "unknown";
    const timestamp = toStringOrEmpty(row.last_used) || new Date(0).toISOString();
    const requestCount = toNumber(row.request_count);
    const promptTokens = toNumber(row.tokens_input);
    const completionTokens = toNumber(row.tokens_output);
    const cachedInputTokens = readCachedInputTokens(row);
    const cachedInputTokensComplete = toNumber(row.cached_input_unknown_requests) === 0;
    const entryCost = await calculateAggregateCost(row);

    stats.totalRequests += requestCount;
    stats.totalPromptTokens += promptTokens;
    stats.totalCompletionTokens += completionTokens;
    stats.totalCost += entryCost;
    if (cachedInputTokens !== null)
      stats.totalCachedInputTokens = (stats.totalCachedInputTokens ?? 0) + cachedInputTokens;
    stats.totalCachedInputTokensComplete &&= cachedInputTokensComplete;

    // By Provider
    if (!stats.byProvider[provider]) {
      stats.byProvider[provider] = emptyUsage();
    }
    addUsage(
      stats.byProvider[provider],
      requestCount,
      promptTokens,
      completionTokens,
      entryCost,
      cachedInputTokens,
      cachedInputTokensComplete
    );

    // By Model
    const modelKey = provider ? `${model} (${provider})` : model;
    if (!stats.byModel[modelKey]) {
      stats.byModel[modelKey] = {
        ...emptyUsage(),
        rawModel: model,
        provider,
        lastUsed: timestamp,
      };
    }
    addUsage(
      stats.byModel[modelKey],
      requestCount,
      promptTokens,
      completionTokens,
      entryCost,
      cachedInputTokens,
      cachedInputTokensComplete
    );
    if (new Date(timestamp) > new Date(stats.byModel[modelKey].lastUsed || timestamp)) {
      stats.byModel[modelKey].lastUsed = timestamp;
    }
  }

  const accountRows = db
    .prepare(
      `
        WITH usage_source AS (${sourceSql})
        SELECT provider, model, connection_id, service_tier, ${AGGREGATE_FIELDS}
        FROM usage_source
        WHERE connection_id IS NOT NULL AND connection_id != ''
        GROUP BY provider, model, connection_id, service_tier
      `
    )
    .all(...sourceParams) as unknown[];

  for (const rowRaw of accountRows) {
    const row = asRecord(rowRaw);
    const provider = toStringOrEmpty(row.provider) || "unknown";
    const model = toStringOrEmpty(row.model) || "unknown";
    const timestamp = toStringOrEmpty(row.last_used) || new Date(0).toISOString();
    const connectionId = toStringOrEmpty(row.connection_id);
    const requestCount = toNumber(row.request_count);
    const promptTokens = toNumber(row.tokens_input);
    const completionTokens = toNumber(row.tokens_output);
    const cachedInputTokens = readCachedInputTokens(row);
    const cachedInputTokensComplete =
      !archivedIdentityMissing && toNumber(row.cached_input_unknown_requests) === 0;
    const entryCost = await calculateAggregateCost(row);

    if (connectionId) {
      const accountName =
        connectionMap[connectionId] || getAccountDisplayName({ id: connectionId });
      const accountKey = `${model} (${provider} - ${accountName})`;
      if (!stats.byAccount[accountKey]) {
        stats.byAccount[accountKey] = {
          ...emptyUsage(),
          rawModel: model,
          provider,
          connectionId,
          accountName,
          lastUsed: timestamp,
        };
      }
      addUsage(
        stats.byAccount[accountKey],
        requestCount,
        promptTokens,
        completionTokens,
        entryCost,
        cachedInputTokens,
        cachedInputTokensComplete
      );
      if (new Date(timestamp) > new Date(stats.byAccount[accountKey].lastUsed || timestamp)) {
        stats.byAccount[accountKey].lastUsed = timestamp;
      }
    }
  }

  const apiKeyRows = db
    .prepare(
      `
        WITH usage_source AS (${sourceSql})
        SELECT provider, model, api_key_id, api_key_name, service_tier, ${AGGREGATE_FIELDS}
        FROM usage_source
        WHERE (api_key_id IS NOT NULL AND api_key_id != '')
           OR (api_key_name IS NOT NULL AND api_key_name != '')
        GROUP BY provider, model, api_key_id, api_key_name, service_tier
      `
    )
    .all(...sourceParams) as unknown[];

  for (const rowRaw of apiKeyRows) {
    const row = asRecord(rowRaw);
    const timestamp = toStringOrEmpty(row.last_used) || new Date(0).toISOString();
    const apiKeyId = toStringOrEmpty(row.api_key_id) || null;
    const apiKeyName = toStringOrEmpty(row.api_key_name) || null;
    const requestCount = toNumber(row.request_count);
    const promptTokens = toNumber(row.tokens_input);
    const completionTokens = toNumber(row.tokens_output);
    const cachedInputTokens = readCachedInputTokens(row);
    const cachedInputTokensComplete =
      !archivedIdentityMissing && toNumber(row.cached_input_unknown_requests) === 0;
    const entryCost = await calculateAggregateCost(row);

    if (apiKeyId || apiKeyName) {
      const key = getApiKeyStatsKey(apiKeyId, apiKeyName);
      const displayName =
        (apiKeyId ? currentApiKeyNames.get(apiKeyId) : undefined) ||
        apiKeyName ||
        apiKeyId ||
        "unknown";
      if (!stats.byApiKey[key]) {
        stats.byApiKey[key] = {
          ...emptyUsage(),
          apiKeyId,
          apiKeyName: displayName,
          historicalApiKeyNames: [],
          lastUsed: timestamp,
        };
      }
      const apiKeyStats = stats.byApiKey[key];
      if (apiKeyName && !apiKeyStats.historicalApiKeyNames?.includes(apiKeyName)) {
        apiKeyStats.historicalApiKeyNames?.push(apiKeyName);
      }
      apiKeyStats.apiKeyName = displayName;
      addUsage(
        apiKeyStats,
        requestCount,
        promptTokens,
        completionTokens,
        entryCost,
        cachedInputTokens,
        cachedInputTokensComplete
      );
      if (new Date(timestamp) > new Date(apiKeyStats.lastUsed || timestamp)) {
        apiKeyStats.lastUsed = timestamp;
      }
    }
  }

  const recentRows = db
    .prepare(
      `
        SELECT
          strftime('%Y-%m-%dT%H:%M:00.000Z', timestamp) as minute,
          provider,
          model,
          COALESCE(service_tier, 'standard') as service_tier,
          COUNT(*) as request_count,
          COALESCE(SUM(tokens_input), 0) as tokens_input,
          COALESCE(SUM(tokens_output), 0) as tokens_output,
          COALESCE(SUM(tokens_cache_read), 0) as tokens_cache_read,
          COALESCE(SUM(tokens_cache_creation), 0) as tokens_cache_creation,
          COALESCE(SUM(tokens_reasoning), 0) as tokens_reasoning
        FROM usage_history
        WHERE timestamp >= ? AND timestamp <= ?
        GROUP BY minute, provider, model, service_tier
      `
    )
    .all(tenMinutesAgo.toISOString(), now.toISOString()) as unknown[];

  for (const rowRaw of recentRows) {
    const row = asRecord(rowRaw);
    const minute = toStringOrEmpty(row.minute);
    const bucketKey = new Date(minute).getTime();
    if (!bucketMap[bucketKey]) continue;

    const requestCount = toNumber(row.request_count);
    const promptTokens = toNumber(row.tokens_input);
    const completionTokens = toNumber(row.tokens_output);
    const entryCost = await calculateAggregateCost(row);
    addUsage(
      bucketMap[bucketKey],
      requestCount,
      promptTokens,
      completionTokens,
      entryCost,
      readCachedInputTokens(row)
    );
  }

  return stats;
}
