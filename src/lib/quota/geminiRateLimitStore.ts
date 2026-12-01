/**
 * geminiRateLimitStore.ts — SQLite persistence adapter for Gemini AI Studio
 * per-(connectionId, model) RPM/TPM/RPD/TPD counters (Phase C(b)).
 *
 * Reuses `provider_quota_state` (precedent: `src/lib/quota/providerQuotaState.ts`):
 *  - Daily counters: `gemini:<modelKey>:rpd` and `gemini:<modelKey>:tpd`
 *    (window aligned to Pacific Time midnight).
 *  - Rolling 60s minute samples: 1-second sub-window rows
 *    `gemini:<modelKey>:rpm:s:<epochSec>` and `gemini:<modelKey>:tpm:s:<epochSec>`
 *    whose `window_start` / `window_reset` reflect `ts` .. `ts + 60_000`.
 *    Because each sample carries its own rolling expiry instead of a wall-clock
 *    minute boundary, a request at 12:00:59 survives a restart at 12:01:01 with
 *    58 seconds remaining even when `usage_history` has no entry (e.g. TTS or
 *    pre-completion reservations).
 *  - A confirmed upstream daily 429 saturates the RPD row via `saturateGeminiRpdRow`; the
 *    restart-surviving lockout itself is a separate marker row (`geminiDailyLockout.ts`).
 *  - `usage_history.request_units` (batched embedding item count) seeds N requests per row.
 *
 * Fail-open: any DB error is logged and swallowed so request dispatch is never broken.
 */

import { getDbInstance } from "@/lib/db/core";
import { createLogger } from "@/shared/utils/logger";
import {
  getNextPacificMidnightMs,
  getPacificDayStartMs,
  resolveCanonicalModelKey,
  setGeminiCounterPersistenceAdapter,
  type GeminiCounterPersistenceAdapter,
  type GeminiCounterSnapshot,
  type GeminiEffectiveRateLimits,
} from "@omniroute/open-sse/services/geminiRateLimitTracker.ts";
import { normalizeRequestUnits } from "@omniroute/open-sse/services/geminiQuotaParityHelpers.ts";

const log = createLogger("quota:gemini-rate-limit-store");

const MINUTE_WINDOW_MS = 60_000;

interface QuotaStateRow {
  model?: string;
  tokens_used?: number;
  token_limit?: number;
  window_start?: number;
  window_reset?: number;
}

interface UsageHistoryRow {
  model?: string;
  timestamp?: string;
  tokens_input?: number;
  request_units?: number | null;
}

function makeBucketModelKey(modelKey: string, bucket: "rpd" | "tpd" | "rpm" | "tpm"): string {
  return `gemini:${modelKey}:${bucket}`;
}

function makeRollingSamplePrefix(modelKey: string, bucket: "rpm" | "tpm"): string {
  return `gemini:${modelKey}:${bucket}:s:`;
}

function makeRollingSampleKey(modelKey: string, bucket: "rpm" | "tpm", tsMs: number): string {
  return `${makeRollingSamplePrefix(modelKey, bucket)}${Math.floor(tsMs / 1_000)}`;
}

function upsertBucketRow(
  connectionId: string,
  bucketModelKey: string,
  delta: number,
  limit: number,
  windowStart: number,
  windowReset: number,
  nowMs: number,
  mode: "increment" | "seed" = "increment"
): void {
  if (delta === 0) return;
  const db = getDbInstance();
  const existing = db
    .prepare(
      "SELECT tokens_used, token_limit, window_start, window_reset FROM provider_quota_state WHERE connection_id = ? AND model = ?"
    )
    .get(connectionId, bucketModelKey) as QuotaStateRow | undefined;

  const updatedAt = new Date(nowMs).toISOString();

  if (!existing) {
    if (delta <= 0) return;
    db.prepare(
      `INSERT OR REPLACE INTO provider_quota_state
       (connection_id, model, tokens_used, token_limit, window_start, window_reset, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).run(connectionId, bucketModelKey, delta, limit, windowStart, windowReset, updatedAt);
    return;
  }

  const prevReset = Number(existing.window_reset ?? 0);
  const prevStart = Number(existing.window_start ?? 0);
  const prevUsed = Math.max(0, Number(existing.tokens_used ?? 0));
  const prevLimit = Math.max(0, Number(existing.token_limit ?? 0));
  const rolledOver = prevReset > 0 && nowMs >= prevReset;

  const nextUsed =
    mode === "seed"
      ? rolledOver
        ? Math.max(0, delta)
        : Math.max(prevUsed, delta)
      : rolledOver
        ? Math.max(0, delta)
        : Math.max(0, prevUsed + delta);
  const nextLimit = limit > 0 ? limit : prevLimit;
  const nextStart = rolledOver ? windowStart : prevStart || windowStart;
  const nextReset = rolledOver ? windowReset : prevReset || windowReset;

  db.prepare(
    `UPDATE provider_quota_state
     SET tokens_used = ?, token_limit = ?, window_start = ?, window_reset = ?, updated_at = ?
     WHERE connection_id = ? AND model = ?`
  ).run(nextUsed, nextLimit, nextStart, nextReset, updatedAt, connectionId, bucketModelKey);
}

function upsertRollingSampleRow(
  connectionId: string,
  modelKey: string,
  bucket: "rpm" | "tpm",
  delta: number,
  sampleTsMs: number,
  nowMs: number,
  mode: "increment" | "seed" = "increment"
): void {
  if (delta === 0) return;
  const db = getDbInstance();
  const sampleKey = makeRollingSampleKey(modelKey, bucket, sampleTsMs);
  const sampleResetMs = sampleTsMs + MINUTE_WINDOW_MS;
  const updatedAt = new Date(nowMs).toISOString();

  const existing = db
    .prepare(
      "SELECT tokens_used, window_start, window_reset FROM provider_quota_state WHERE connection_id = ? AND model = ?"
    )
    .get(connectionId, sampleKey) as QuotaStateRow | undefined;

  if (!existing) {
    if (delta <= 0) return;
    db.prepare(
      `INSERT OR REPLACE INTO provider_quota_state
       (connection_id, model, tokens_used, token_limit, window_start, window_reset, updated_at)
       VALUES (?, ?, ?, 0, ?, ?, ?)`
    ).run(connectionId, sampleKey, delta, sampleTsMs, sampleResetMs, updatedAt);
    return;
  }

  const prevReset = Number(existing.window_reset ?? 0);
  const prevStart = Number(existing.window_start ?? 0);
  const prevUsed = Math.max(0, Number(existing.tokens_used ?? 0));
  const expired = prevReset > 0 && nowMs >= prevReset;

  const nextUsed =
    mode === "seed"
      ? expired
        ? Math.max(0, delta)
        : Math.max(prevUsed, delta)
      : expired
        ? Math.max(0, delta)
        : prevUsed + delta;

  if (nextUsed <= 0) {
    db.prepare("DELETE FROM provider_quota_state WHERE connection_id = ? AND model = ?").run(
      connectionId,
      sampleKey
    );
    return;
  }

  const nextStart = expired
    ? sampleTsMs
    : prevStart > 0
      ? Math.min(prevStart, sampleTsMs)
      : sampleTsMs;
  const nextReset = expired ? sampleResetMs : Math.max(prevReset, sampleResetMs);

  db.prepare(
    `UPDATE provider_quota_state
     SET tokens_used = ?, window_start = ?, window_reset = ?, updated_at = ?
     WHERE connection_id = ? AND model = ?`
  ).run(nextUsed, nextStart, nextReset, updatedAt, connectionId, sampleKey);
}

function pruneExpiredRollingSamples(
  connectionId: string,
  modelKey: string,
  bucket: "rpm" | "tpm",
  nowMs: number
): void {
  const db = getDbInstance();
  const prefix = makeRollingSamplePrefix(modelKey, bucket);
  const upperBound = `${prefix.slice(0, -1)};`;
  db.prepare(
    `DELETE FROM provider_quota_state
     WHERE connection_id = ? AND model >= ? AND model < ? AND window_reset <= ?`
  ).run(connectionId, prefix, upperBound, nowMs);
}

const COUNTER_ROW_KEY_RE = /^gemini:(.+):(rpd|tpd|rpm|tpm)(:s:\d+)?$/;

/**
 * Counter rows used to be keyed by the raw lookup key, so alias IDs such as
 * `gemini-embedding-2-preview` or `gemini-2.5-flash-preview-tts` wrote their own
 * `gemini:<alias>:…` rows. Counters are now keyed by the canonical model key, so on
 * hydration fold any still-active alias rows into the canonical rows (summing: the
 * alias counters tracked disjoint requests) and delete the alias rows so a later
 * restart never counts them twice. Expired alias rows are just deleted.
 */
function foldLegacyAliasRows(connectionId: string, modelKey: string, nowMs: number): void {
  const db = getDbInstance();
  const rows = db
    .prepare(
      `SELECT model, tokens_used, token_limit, window_start, window_reset
       FROM provider_quota_state
       WHERE connection_id = ? AND model >= 'gemini:' AND model < 'gemini;'`
    )
    .all(connectionId) as QuotaStateRow[];

  const canonicalByAlias = new Map<string, string>();
  for (const row of rows) {
    const rowKey = row.model;
    const match = rowKey ? COUNTER_ROW_KEY_RE.exec(rowKey) : null;
    if (!rowKey || !match) continue;
    const rowModelKey = match[1];
    const bucket = match[2] as "rpd" | "tpd" | "rpm" | "tpm";
    const isRollingSample = match[3] !== undefined;
    if (rowModelKey === modelKey) continue;
    let canonical = canonicalByAlias.get(rowModelKey);
    if (canonical === undefined) {
      canonical = resolveCanonicalModelKey(rowModelKey);
      canonicalByAlias.set(rowModelKey, canonical);
    }
    if (canonical !== modelKey) continue;

    const used = Math.max(0, Number(row.tokens_used ?? 0));
    const start = Number(row.window_start ?? 0);
    const reset = Number(row.window_reset ?? 0);
    if (used > 0 && reset > nowMs) {
      if (isRollingSample && (bucket === "rpm" || bucket === "tpm")) {
        const sampleTs = start > 0 ? start : reset - MINUTE_WINDOW_MS;
        upsertRollingSampleRow(connectionId, modelKey, bucket, used, sampleTs, nowMs);
      } else {
        const limit = Math.max(0, Number(row.token_limit ?? 0));
        const bucketKey = makeBucketModelKey(modelKey, bucket);
        upsertBucketRow(connectionId, bucketKey, used, limit, start, reset, nowMs);
      }
    }
    db.prepare("DELETE FROM provider_quota_state WHERE connection_id = ? AND model = ?").run(
      connectionId,
      rowKey
    );
  }
}

function seedFromUsageHistory(
  connectionId: string,
  modelKey: string,
  nowMs: number,
  dayStartMs: number
): {
  dailyRequests: number;
  dailyTokens: number;
  minuteRequestTimestamps: number[];
  minuteTokenSamples: Array<{ ts: number; tokens: number }>;
} {
  const db = getDbInstance();
  const minuteStartMs = nowMs - MINUTE_WINDOW_MS;
  const lowerBoundIso = new Date(Math.min(dayStartMs, minuteStartMs)).toISOString();

  const rows = db
    .prepare(
      `SELECT model, timestamp, tokens_input, request_units
       FROM usage_history
       WHERE provider = 'gemini' AND connection_id = ? AND timestamp >= ? AND success = 1`
    )
    .all(connectionId, lowerBoundIso) as UsageHistoryRow[];

  let dailyRequests = 0;
  let dailyTokens = 0;
  const minuteRequestTimestamps: number[] = [];
  const minuteTokenSamples: Array<{ ts: number; tokens: number }> = [];

  for (const row of rows) {
    if (!row.model || resolveCanonicalModelKey(row.model) !== modelKey) continue;
    const ts = row.timestamp ? Date.parse(row.timestamp) : Number.NaN;
    if (!Number.isFinite(ts) || ts > nowMs + 1_000) continue;

    const inputTokens =
      typeof row.tokens_input === "number" &&
      Number.isFinite(row.tokens_input) &&
      row.tokens_input > 0
        ? Math.floor(row.tokens_input)
        : 0;
    // Batched embeddings persist one row carrying N request units (Issue #53).
    const units = normalizeRequestUnits(row.request_units);

    if (ts >= dayStartMs) {
      dailyRequests += units;
      dailyTokens += inputTokens;
    }
    if (ts >= minuteStartMs) {
      for (let i = 0; i < units; i++) minuteRequestTimestamps.push(ts);
      if (inputTokens > 0) {
        minuteTokenSamples.push({ ts, tokens: inputTokens });
      }
    }
  }

  return {
    dailyRequests,
    dailyTokens,
    minuteRequestTimestamps,
    minuteTokenSamples,
  };
}

export const sqliteGeminiCounterPersistenceAdapter: GeminiCounterPersistenceAdapter = {
  loadCounters(
    connectionId: string,
    modelKey: string,
    nowMs: number,
    dayStartMs: number,
    dayResetMs: number
  ): GeminiCounterSnapshot | null {
    if (!connectionId || !modelKey) return null;
    try {
      foldLegacyAliasRows(connectionId, modelKey, nowMs);
      const db = getDbInstance();
      const modelPrefix = `gemini:${modelKey}:`;
      const modelUpperBound = `gemini:${modelKey};`;
      const rpdKey = makeBucketModelKey(modelKey, "rpd");
      const tpdKey = makeBucketModelKey(modelKey, "tpd");
      const legacyRpmKey = makeBucketModelKey(modelKey, "rpm");
      const legacyTpmKey = makeBucketModelKey(modelKey, "tpm");
      const rpmSamplePrefix = makeRollingSamplePrefix(modelKey, "rpm");
      const tpmSamplePrefix = makeRollingSamplePrefix(modelKey, "tpm");

      const rows = db
        .prepare(
          `SELECT model, tokens_used, token_limit, window_start, window_reset
           FROM provider_quota_state
           WHERE connection_id = ? AND model >= ? AND model < ?`
        )
        .all(connectionId, modelPrefix, modelUpperBound) as QuotaStateRow[];

      const byKey = new Map<string, QuotaStateRow>();
      const persistedRpmTimestamps: number[] = [];
      const persistedTpmSamples: Array<{ ts: number; tokens: number }> = [];
      const cutoff = nowMs - MINUTE_WINDOW_MS;

      for (const row of rows) {
        const key = row.model;
        if (!key) continue;
        byKey.set(key, row);

        const used = Math.max(0, Number(row.tokens_used ?? 0));
        const reset = Number(row.window_reset ?? 0);
        const start = Number(row.window_start ?? 0);
        if (used <= 0 || !(reset > nowMs)) continue;

        if (key.startsWith(rpmSamplePrefix)) {
          const sampleTs = Math.min(
            nowMs,
            Math.max(cutoff, start > 0 ? start : reset - MINUTE_WINDOW_MS)
          );
          for (let i = 0; i < used; i++) {
            persistedRpmTimestamps.push(sampleTs);
          }
        } else if (key.startsWith(tpmSamplePrefix)) {
          const sampleTs = Math.min(
            nowMs,
            Math.max(cutoff, start > 0 ? start : reset - MINUTE_WINDOW_MS)
          );
          persistedTpmSamples.push({ ts: sampleTs, tokens: used });
        }
      }

      persistedRpmTimestamps.sort((a, b) => a - b);
      persistedTpmSamples.sort((a, b) => a.ts - b.ts);

      const readFresh = (key: string): { used: number; start: number; reset: number } => {
        const row = byKey.get(key);
        if (!row) return { used: 0, start: 0, reset: 0 };
        const reset = Number(row.window_reset ?? 0);
        if (reset > 0 && nowMs >= reset) return { used: 0, start: 0, reset: 0 };
        return {
          used: Math.max(0, Number(row.tokens_used ?? 0)),
          start: Number(row.window_start ?? 0),
          reset,
        };
      };

      const persistedRpd = readFresh(rpdKey);
      const persistedTpd = readFresh(tpdKey);
      const legacyRpm = readFresh(legacyRpmKey);
      const legacyTpm = readFresh(legacyTpmKey);

      const persistedRollingRpmCount = persistedRpmTimestamps.length;
      const persistedRollingTpmTotal = persistedTpmSamples.reduce((sum, s) => sum + s.tokens, 0);
      const persistedRpmCount = Math.max(persistedRollingRpmCount, legacyRpm.used);
      const persistedTpmTotal = Math.max(persistedRollingTpmTotal, legacyTpm.used);

      const history = seedFromUsageHistory(connectionId, modelKey, nowMs, dayStartMs);

      const dailyRequests = Math.max(persistedRpd.used, history.dailyRequests);
      const dailyTokens = Math.max(persistedTpd.used, history.dailyTokens);
      const minuteRequests = Math.max(persistedRpmCount, history.minuteRequestTimestamps.length);
      const historyMinuteTokens = history.minuteTokenSamples.reduce((sum, s) => sum + s.tokens, 0);
      const minuteTokens = Math.max(persistedTpmTotal, historyMinuteTokens);

      // Persist seeded values when cold provider_quota_state lagged behind usage_history
      if (history.dailyRequests > persistedRpd.used) {
        upsertBucketRow(
          connectionId,
          rpdKey,
          history.dailyRequests,
          0,
          dayStartMs,
          dayResetMs,
          nowMs,
          "seed"
        );
      }
      if (history.dailyTokens > persistedTpd.used) {
        upsertBucketRow(
          connectionId,
          tpdKey,
          history.dailyTokens,
          0,
          dayStartMs,
          dayResetMs,
          nowMs,
          "seed"
        );
      }
      if (history.minuteRequestTimestamps.length > persistedRollingRpmCount) {
        const countsBySec = new Map<number, { ts: number; count: number }>();
        for (const ts of history.minuteRequestTimestamps) {
          const sec = Math.floor(ts / 1_000);
          const existing = countsBySec.get(sec);
          if (existing) {
            existing.count += 1;
            existing.ts = Math.min(existing.ts, ts);
          } else {
            countsBySec.set(sec, { ts, count: 1 });
          }
        }
        for (const entry of countsBySec.values()) {
          upsertRollingSampleRow(
            connectionId,
            modelKey,
            "rpm",
            entry.count,
            entry.ts,
            nowMs,
            "seed"
          );
        }
      }
      if (historyMinuteTokens > persistedRollingTpmTotal) {
        const tokensBySec = new Map<number, { ts: number; tokens: number }>();
        for (const sample of history.minuteTokenSamples) {
          const sec = Math.floor(sample.ts / 1_000);
          const existing = tokensBySec.get(sec);
          if (existing) {
            existing.tokens += sample.tokens;
            existing.ts = Math.min(existing.ts, sample.ts);
          } else {
            tokensBySec.set(sec, { ts: sample.ts, tokens: sample.tokens });
          }
        }
        for (const entry of tokensBySec.values()) {
          upsertRollingSampleRow(
            connectionId,
            modelKey,
            "tpm",
            entry.tokens,
            entry.ts,
            nowMs,
            "seed"
          );
        }
      }

      if (dailyRequests === 0 && dailyTokens === 0 && minuteRequests === 0 && minuteTokens === 0) {
        return null;
      }

      const chosenRpmTimestamps =
        history.minuteRequestTimestamps.length >= persistedRollingRpmCount &&
        history.minuteRequestTimestamps.length > 0 &&
        history.minuteRequestTimestamps.length >= legacyRpm.used
          ? history.minuteRequestTimestamps
          : persistedRollingRpmCount >= legacyRpm.used && persistedRollingRpmCount > 0
            ? persistedRpmTimestamps
            : undefined;

      const chosenTpmSamples =
        historyMinuteTokens >= persistedRollingTpmTotal &&
        history.minuteTokenSamples.length > 0 &&
        historyMinuteTokens >= legacyTpm.used
          ? history.minuteTokenSamples
          : persistedRollingTpmTotal >= legacyTpm.used && persistedTpmSamples.length > 0
            ? persistedTpmSamples
            : undefined;

      const rollingStart =
        chosenRpmTimestamps?.[0] ??
        chosenTpmSamples?.[0]?.ts ??
        legacyRpm.start ??
        legacyTpm.start ??
        cutoff;
      const latestSampleTs = Math.max(
        chosenRpmTimestamps?.[chosenRpmTimestamps.length - 1] ?? 0,
        chosenTpmSamples?.[chosenTpmSamples.length - 1]?.ts ?? 0
      );
      const rollingReset =
        latestSampleTs > 0
          ? latestSampleTs + MINUTE_WINDOW_MS
          : Math.max(legacyRpm.reset, legacyTpm.reset, nowMs + MINUTE_WINDOW_MS);

      return {
        dailyRequests,
        dailyTokens,
        dayStartMs,
        dayResetMs,
        minuteRequests,
        minuteTokens,
        minuteWindowStartMs: rollingStart,
        minuteWindowResetMs: rollingReset,
        ...(chosenRpmTimestamps ? { minuteRequestTimestamps: chosenRpmTimestamps } : {}),
        ...(chosenTpmSamples ? { minuteTokenSamples: chosenTpmSamples } : {}),
      };
    } catch (err) {
      log.warn(
        { err: (err as Error)?.message, connectionId, modelKey },
        "loadCounters failed — fail-open"
      );
      return null;
    }
  },

  persistDelta(params: {
    connectionId: string;
    modelKey: string;
    dailyRequestDelta: number;
    minuteRequestDelta: number;
    tokenDelta: number;
    nowMs: number;
    dayStartMs: number;
    dayResetMs: number;
    limits: GeminiEffectiveRateLimits;
  }): void {
    const {
      connectionId,
      modelKey,
      dailyRequestDelta,
      minuteRequestDelta,
      tokenDelta,
      nowMs,
      dayStartMs,
      dayResetMs,
      limits,
    } = params;
    if (!connectionId || !modelKey) return;
    try {
      if (dailyRequestDelta !== 0) {
        upsertBucketRow(
          connectionId,
          makeBucketModelKey(modelKey, "rpd"),
          dailyRequestDelta,
          limits.rpd,
          dayStartMs,
          dayResetMs,
          nowMs
        );
      }
      if (minuteRequestDelta !== 0) {
        upsertRollingSampleRow(connectionId, modelKey, "rpm", minuteRequestDelta, nowMs, nowMs);
        pruneExpiredRollingSamples(connectionId, modelKey, "rpm", nowMs);
      }
      if (tokenDelta > 0) {
        upsertRollingSampleRow(connectionId, modelKey, "tpm", tokenDelta, nowMs, nowMs);
        pruneExpiredRollingSamples(connectionId, modelKey, "tpm", nowMs);
        upsertBucketRow(
          connectionId,
          makeBucketModelKey(modelKey, "tpd"),
          tokenDelta,
          limits.tpd,
          dayStartMs,
          dayResetMs,
          nowMs
        );
      }
    } catch (err) {
      log.warn(
        { err: (err as Error)?.message, connectionId, modelKey },
        "persistDelta failed — best-effort"
      );
    }
  },
};

/**
 * Raise the persisted Pacific-day RPD row of `(connectionId, canonical modelKey)` to at
 * least `target` (never lowers it) with `token_limit = target`, so a confirmed upstream
 * daily 429 survives restarts until the next Pacific midnight (Issue #53). Best-effort.
 */
export function saturateGeminiRpdRow(
  connectionId: string,
  modelKey: string,
  target: number,
  nowMs: number = Date.now()
): void {
  if (!connectionId || !modelKey || !(target > 0)) return;
  try {
    const dayStartMs = getPacificDayStartMs(nowMs);
    const dayResetMs = getNextPacificMidnightMs(nowMs);
    const rpdKey = makeBucketModelKey(modelKey, "rpd");
    upsertBucketRow(connectionId, rpdKey, target, target, dayStartMs, dayResetMs, nowMs, "seed");
  } catch (err) {
    log.warn(
      { err: (err as Error)?.message, connectionId, modelKey },
      "saturateGeminiRpdRow failed — best-effort"
    );
  }
}

export function registerGeminiRateLimitPersistence(): void {
  setGeminiCounterPersistenceAdapter(sqliteGeminiCounterPersistenceAdapter);
}

// Auto-register when loaded inside the Next.js/server runtime
registerGeminiRateLimitPersistence();
