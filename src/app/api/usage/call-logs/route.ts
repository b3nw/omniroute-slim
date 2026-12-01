import { NextResponse } from "next/server";
export const dynamic = "force-dynamic";
import { requireManagementAuth } from "@/lib/api/requireManagementAuth";
import { getCallLogs } from "@/lib/usageDb";
import { getCompletedDetails, getPendingById } from "@/lib/usage/usageHistory";
import {
  callLogCorrelationKey,
  getEstablishedCallLogId,
  getEstablishedPairDelta,
  linkCompletedDetailToCallLog,
  resolveDetailStatus,
} from "@/lib/usage/completedRequestDetails";
import { getProviderConnections } from "@/lib/db/providers";
import { getProviderNodes } from "@/models";
import { matchesSearch } from "@/shared/utils/turkishText";
import { detectFormatFromEndpoint } from "@omniroute/open-sse/services/provider.ts";
import {
  isInternalCallLogRow,
  matchesAnyCallLogCategory,
  parseComboFilter,
} from "@/lib/usage/callLogs/classification";
import { parseExcludedCategoriesParam } from "@/shared/utils/callLogCategories";

type CallLogListRowsInput = {
  logs: any[];
  connections: any[];
  providerDisplayNames?: Map<string, string>;
  pendingDetails: Iterable<any>;
  completedDetails: Iterable<any>;
  now?: number;
};

/**
 * In-memory pending/completed details don't carry a source format, so the Req Protocol
 * column would otherwise fall back to the raw provider id. Derive it from the client
 * endpoint/body the same way the request pipeline does.
 */
function inferDetailSourceFormat(detail: any): string | null {
  if (!detail?.clientEndpoint && !detail?.clientRequest) return null;
  try {
    const body =
      detail.clientRequest && typeof detail.clientRequest === "object" ? detail.clientRequest : {};
    return detectFormatFromEndpoint(body, detail.clientEndpoint || "/v1/chat/completions") || null;
  } catch {
    return null;
  }
}

/**
 * Maximum distance between an in-memory detail's completion time and a persisted row's
 * timestamp for the two to be treated as the same attempt via the correlation fallback.
 */
const CORRELATION_PAIR_WINDOW_MS = 2_000;

function rowTimestampMs(row: any): number {
  const value = Date.parse(String(row?.timestamp || ""));
  return Number.isFinite(value) ? value : 0;
}

function rowPriority(row: any): number {
  if (row?.active) return 0;
  if (row?.completed) return 1;
  return 2;
}

/**
 * JS mirror of the `hideInternal` / `excludeCategories` SQL predicates in getCallLogs(),
 * so in-memory active/completed rows are hidden exactly like persisted rows.
 */
function rowPassesVisibilityFilters(row: any, filter: Record<string, any>): boolean {
  if (filter.hideInternal === true && isInternalCallLogRow(row ?? {})) return false;
  if (filter.excludeCategories?.length > 0) {
    return !matchesAnyCallLogCategory(row ?? {}, filter.excludeCategories);
  }
  return true;
}

/**
 * JS mirror of getCallLogs()' `model` filter (`cl.model` OR `cl.requested_model`) and
 * `combo` filter (`combo=1` = any combo, otherwise a combo-name substring).
 */
function rowMatchesModelAndCombo(row: any, filter: Record<string, any>): boolean {
  const modelTerm = filter.model ? String(filter.model) : "";
  if (modelTerm && !matchesSearch(row?.model || "", modelTerm)) {
    if (!matchesSearch(row?.requestedModel || "", modelTerm)) return false;
  }
  const comboFilter = parseComboFilter(filter.combo);
  if (comboFilter === true) return Boolean(row?.comboName);
  return comboFilter === null || matchesSearch(row?.comboName || "", comboFilter);
}

/**
 * Applies the active filter predicates to a single merged call-log row.
 *
 * `getCallLogs()` already filters the persisted DB rows server-side, but the
 * in-memory entries (active/pending + recently-completed) are merged in by
 * `buildCallLogListRows()` and would otherwise bypass every filter except
 * `correlationId`. Running the same predicates over the merged rows closes that
 * gap. It is idempotent for DB rows (they already satisfy the predicate) while
 * correctly excluding in-memory rows that do not match.
 */
export function rowMatchesFilter(row: any, filter: Record<string, any>): boolean {
  if (!filter) return true;

  if (filter.status === "error") {
    if (!(Number(row?.status) >= 400 || Boolean(row?.error))) return false;
  } else if (filter.status === "ok") {
    if (!(Number(row?.status) >= 200 && Number(row?.status) < 300)) return false;
  } else if (
    typeof filter.status === "number" ||
    (typeof filter.status === "string" && !isNaN(Number(filter.status)))
  ) {
    if (Number(row?.status) !== Number(filter.status)) return false;
  }

  if (!rowMatchesModelAndCombo(row, filter)) return false;
  if (filter.provider && !matchesSearch(row?.provider || "", String(filter.provider))) {
    return false;
  }
  if (filter.account && !matchesSearch(row?.account || "", String(filter.account))) {
    return false;
  }
  if (filter.apiKey && !matchesSearch(row?.apiKeyName || "", String(filter.apiKey))) {
    return false;
  }
  if (
    filter.correlationId &&
    !matchesSearch(row?.correlationId || "", String(filter.correlationId))
  ) {
    return false;
  }
  if (!rowPassesVisibilityFilters(row, filter)) return false;
  if (filter.search) {
    const term = String(filter.search);
    const tokens = term.split(/\s+/).filter(Boolean);
    const positiveTokens = tokens.filter((t) => !t.startsWith("-") || t.length === 1);
    const negativeTokens = tokens
      .filter((t) => t.startsWith("-") && t.length > 1)
      .map((t) => t.substring(1));

    const haystack = [
      row?.model,
      row?.requestedModel,
      row?.provider,
      row?.providerDisplay,
      row?.account,
      row?.apiKeyName,
      row?.comboName,
      row?.comboStepId,
      row?.comboExecutionKey,
      row?.correlationId,
      row?.error,
      row?.path,
    ]
      .filter(Boolean)
      .join(" ");

    // Must match ALL positive tokens
    for (const pToken of positiveTokens) {
      if (!matchesSearch(haystack, pToken)) return false;
    }

    // Must NOT match ANY negative tokens
    for (const nToken of negativeTokens) {
      if (matchesSearch(haystack, nToken)) return false;
    }
  }

  return true;
}

export function buildCallLogListRows({
  logs,
  connections,
  providerDisplayNames = new Map<string, string>(),
  pendingDetails,
  completedDetails,
  now = Date.now(),
}: CallLogListRowsInput): any[] {
  const connectionNames = new Map(
    connections.map((connection: any) => [
      connection.id,
      connection.displayName || connection.name || connection.email || connection.id,
    ])
  );
  const getProviderDisplay = (providerId: unknown): string | null => {
    if (typeof providerId !== "string" || providerId.length === 0) return null;
    return providerDisplayNames.get(providerId) || null;
  };

  // Include active (in-flight) requests from the pending-by-id map
  // so they appear in the logs grid alongside persisted entries.
  const activeEntries: any[] = [];

  for (const detail of pendingDetails) {
    activeEntries.push({
      id: detail.id,
      timestamp: new Date(detail.startedAt).toISOString(),
      method: "",
      path: detail.clientEndpoint || "",
      status: 0,
      model: detail.model,
      requestedModel: null,
      provider: detail.provider,
      providerDisplay: getProviderDisplay(detail.provider),
      account: connectionNames.get(detail.connectionId || "") || detail.connectionId || "unknown",
      connectionId: detail.connectionId,
      duration: Math.max(0, now - detail.startedAt),
      timeToFirstTokenMs: null,
      tokens: { in: 0, out: 0 },
      cacheSource: null,
      sourceFormat: inferDetailSourceFormat(detail),
      targetFormat: null,
      apiKeyId: null,
      apiKeyName: null,
      comboName: null,
      error: null,
      correlationId: detail.correlationId || null,
      requestType: detail.requestType ?? null,
      active: true,
    });
  }

  const pendingIds = new Set(activeEntries.map((entry) => entry.id));
  // Persisted rows were originally keyed on the chatCore trace id (#13481) and later
  // decoupled to random UUIDs (#14474), so in-memory copies are matched via `callLogId`,
  // falling through to the correlation key when `detail.callLogId` matches no persisted row.
  // Retry attempts can share a correlationId (and even a status), so persisted rows are
  // pooled per correlation key and each fallback detail is paired 1-to-1 with a remaining
  // row of a compatible status whose timestamp lies within CORRELATION_PAIR_WINDOW_MS of
  // the detail's completion; a detail with no such row is an unwritten attempt and is kept.
  // Exact matches reserve their persisted row first, so an unwritten attempt ordered before
  // an exactly linked one cannot consume that row and hide itself. Status pairing matters
  // because the persisted query may be status-filtered (e.g. `status=ok` returns only the
  // 200 of a 429 → 200 retry).
  const remainingCorrelationLogs = new Map<string, any[]>();
  const logsById = new Map<string, any>();
  for (const log of logs) {
    if (log.id) logsById.set(log.id, log);
    const key = callLogCorrelationKey(log);
    if (!key) continue;
    const pool = remainingCorrelationLogs.get(key) || [];
    pool.push(log);
    remainingCorrelationLogs.set(key, pool);
  }
  const removeFromPool = (log: any) => {
    const pool = remainingCorrelationLogs.get(callLogCorrelationKey(log) || "");
    const index = pool?.indexOf(log) ?? -1;
    if (index >= 0) pool!.splice(index, 1);
  };
  const exactPersistedMatch = (detail: any) =>
    logsById.get(detail.id) || (detail.callLogId ? logsById.get(detail.callLogId) : undefined);
  // Materialize once: callers pass single-use iterators (e.g. `Map.values()`).
  const completedList = Array.from(completedDetails);
  for (const detail of completedList) {
    const log = exactPersistedMatch(detail);
    if (log) {
      removeFromPool(log);
      if (log.id) linkCompletedDetailToCallLog(log.id, detail, 0);
    }
  }
  // Collect every compatible (detail, persisted row) pair and compute a maximum-cardinality
  // matching: seed it greedily by exact status first and closest timing second, then grow
  // it with augmenting paths. Greedy alone can strand an attempt when pairing windows
  // overlap (rows at T and T+1.9s, details at T+1s and T+3s: the first detail takes the
  // closer T+1.9s row and leaves the second detail with nothing), and every detail left
  // unpaired renders as a duplicate row.
  const fallbackPairs: { detail: any; log: any; statusExact: boolean; delta: number }[] = [];
  for (const detail of completedList) {
    if (exactPersistedMatch(detail) || pendingIds.has(detail.id)) continue;
    const key = callLogCorrelationKey(detail);
    const pool = key ? remainingCorrelationLogs.get(key) : undefined;
    if (!pool?.length) continue;
    const detailTime =
      typeof detail.completedAt === "number" ? detail.completedAt : detail.startedAt;
    const detailStatus = resolveDetailStatus(detail);
    for (const log of pool) {
      const logStatus = typeof log.status === "number" ? log.status : null;
      // Decline unknown-status matches against known persisted statuses, and require
      // matching status codes when both are known.
      if (logStatus !== null) {
        if (detailStatus !== logStatus) continue;
      } else if (detailStatus !== null) {
        continue;
      }
      const statusExact = logStatus !== null && detailStatus === logStatus;
      const logTime = Date.parse(String(log.timestamp || ""));

      // A persisted row logged before this attempt even started belongs to an earlier attempt.
      if (
        typeof detail.startedAt === "number" &&
        Number.isFinite(logTime) &&
        logTime < detail.startedAt
      ) {
        continue;
      }

      // Unknown timing on either side is compatible but ranked after any timed match.
      const delta =
        Number.isFinite(logTime) && Number.isFinite(detailTime)
          ? Math.abs(detailTime - logTime)
          : Number.POSITIVE_INFINITY;
      if (Number.isFinite(delta) && delta > CORRELATION_PAIR_WINDOW_MS) continue;

      // Consult established association before fallback matching: avoid replacing a stronger
      // match (smaller delta) with a weaker match when the established row is absent.
      const establishedOwner = getEstablishedCallLogId(detail.id);
      if (establishedOwner && establishedOwner !== log.id && !logsById.has(establishedOwner)) {
        const establishedDelta = getEstablishedPairDelta(detail.id) ?? 0;
        if (delta >= establishedDelta) continue;
      }

      fallbackPairs.push({ detail, log, statusExact, delta });
    }
  }
  fallbackPairs.sort(
    (a, b) =>
      Number(b.statusExact) - Number(a.statusExact) || (a.delta === b.delta ? 0 : a.delta - b.delta)
  );
  const pairDelta = new Map<any, Map<any, number>>();
  for (const { detail, log, delta } of fallbackPairs) {
    let m = pairDelta.get(detail);
    if (!m) {
      m = new Map();
      pairDelta.set(detail, m);
    }
    m.set(log, delta);
  }
  // Candidate rows per detail, in preference order (fallbackPairs is already sorted).
  const candidateLogs = new Map<any, any[]>();
  for (const { detail, log } of fallbackPairs) {
    const candidates = candidateLogs.get(detail) || [];
    candidates.push(log);
    candidateLogs.set(detail, candidates);
  }
  const logForDetail = new Map<any, any>();
  const detailForLog = new Map<any, any>();
  for (const { detail, log } of fallbackPairs) {
    if (logForDetail.has(detail) || detailForLog.has(log)) continue;
    logForDetail.set(detail, log);
    detailForLog.set(log, detail);
  }
  const augment = (detail: any, visitedLogs: Set<any>): boolean => {
    for (const log of candidateLogs.get(detail) || []) {
      if (visitedLogs.has(log)) continue;
      visitedLogs.add(log);
      const holder = detailForLog.get(log);
      if (holder === undefined || augment(holder, visitedLogs)) {
        logForDetail.set(detail, log);
        detailForLog.set(log, detail);
        return true;
      }
    }
    return false;
  };
  for (const detail of candidateLogs.keys()) {
    if (!logForDetail.has(detail)) augment(detail, new Set());
  }
  // Preserve detail lookup for correlation-deduplicated rows before suppressing them:
  // map the surviving persisted row's id to the in-memory detail so /api/logs/[id] can
  // expose cached pipeline details.
  for (const [detail, log] of logForDetail.entries()) {
    if (log?.id) {
      const delta = pairDelta.get(detail)?.get(log) ?? 0;
      linkCompletedDetailToCallLog(log.id, detail, delta);
    }
  }
  const pairedDetails = new Set<any>(logForDetail.keys());
  const completedEntries: any[] = [];
  for (const detail of completedList) {
    if (exactPersistedMatch(detail) || pendingIds.has(detail.id) || pairedDetails.has(detail)) {
      continue;
    }
    const completedAt = typeof detail.completedAt === "number" ? detail.completedAt : null;
    const duration =
      typeof detail.durationMs === "number" && Number.isFinite(detail.durationMs)
        ? detail.durationMs
        : Math.max(0, (completedAt ?? now) - detail.startedAt);
    completedEntries.push({
      id: detail.id,
      timestamp: new Date(detail.startedAt).toISOString(),
      method: "",
      path: detail.clientEndpoint || "",
      status: typeof detail.status === "number" ? detail.status : detail.error ? 502 : 200,
      model: detail.model,
      requestedModel: null,
      provider: detail.provider,
      providerDisplay: getProviderDisplay(detail.provider),
      account: connectionNames.get(detail.connectionId || "") || detail.connectionId || "unknown",
      connectionId: detail.connectionId,
      duration,
      timeToFirstTokenMs: null,
      tokens: { in: 0, out: 0 },
      cacheSource: null,
      sourceFormat: inferDetailSourceFormat(detail),
      targetFormat: null,
      apiKeyId: null,
      apiKeyName: null,
      comboName: null,
      error: detail.error || null,
      correlationId: detail.correlationId || null,
      requestType: detail.requestType ?? null,
      active: false,
      completed: true,
      completedAt: completedAt ? new Date(completedAt).toISOString() : null,
      detailState: "in-memory",
    });
  }

  return [...activeEntries, ...completedEntries, ...logs].sort((a, b) => {
    // Active requests always on top
    const pa = rowPriority(a);
    const pb = rowPriority(b);
    if (pa !== pb) return pa - pb;
    // Within same priority, newest first
    return rowTimestampMs(b) - rowTimestampMs(a);
  });
}

/** /dashboard/logs persistent filters (applied in SQL and to in-memory rows). */
function applyVisibilityFilterParams(filter: Record<string, any>, searchParams: URLSearchParams) {
  const hideInternal = searchParams.get("hideInternal");
  if (hideInternal === "1" || hideInternal === "true") filter.hideInternal = true;
  const excludeCategories = parseExcludedCategoriesParam(searchParams.get("excludeCategories"));
  if (excludeCategories.length > 0) filter.excludeCategories = excludeCategories;
}

export async function GET(request: Request) {
  try {
    const authError = await requireManagementAuth(request);
    if (authError) return authError;

    const { searchParams } = new URL(request.url);

    const filter: Record<string, any> = {};
    if (searchParams.get("status")) filter.status = searchParams.get("status");
    if (searchParams.get("model")) filter.model = searchParams.get("model");
    if (searchParams.get("provider")) filter.provider = searchParams.get("provider");
    if (searchParams.get("account")) filter.account = searchParams.get("account");
    if (searchParams.get("apiKey")) filter.apiKey = searchParams.get("apiKey");
    if (searchParams.get("combo")) filter.combo = searchParams.get("combo");
    if (searchParams.get("search")) filter.search = searchParams.get("search");
    if (searchParams.get("correlationId")) filter.correlationId = searchParams.get("correlationId");
    if (searchParams.get("limit")) filter.limit = parseInt(searchParams.get("limit"));
    if (searchParams.get("offset")) filter.offset = parseInt(searchParams.get("offset"));
    // Home Recent Requests feed sets excludeTests=1 so connection-test probe rows
    // are dropped at the SQL layer (before LIMIT), not client-side after slicing.
    if (searchParams.get("excludeTests") === "1") filter.excludeTests = true;
    applyVisibilityFilterParams(filter, searchParams);

    const [logs, connections, providerNodes] = await Promise.all([
      getCallLogs(filter),
      getProviderConnections(),
      getProviderNodes(),
    ]);
    const providerDisplayNames = new Map<string, string>(
      (Array.isArray(providerNodes) ? providerNodes : []).flatMap((node: any) => {
        if (typeof node?.id !== "string" || node.id.length === 0) return [];
        const label =
          (typeof node?.name === "string" && node.name.trim().length > 0
            ? node.name.trim()
            : typeof node?.prefix === "string" && node.prefix.trim().length > 0
              ? node.prefix.trim()
              : "") || null;
        return label ? [[node.id, label] as const] : [];
      })
    );

    const rows = buildCallLogListRows({
      logs,
      connections,
      providerDisplayNames,
      pendingDetails: getPendingById().values(),
      completedDetails: getCompletedDetails().values(),
    });

    const filtered = rows.filter((r: any) => rowMatchesFilter(r, filter));
    return NextResponse.json(filtered);
  } catch (error) {
    console.error("[API ERROR] /api/usage/call-logs failed:", error);
    return NextResponse.json({ error: "Failed to fetch call logs" }, { status: 500 });
  }
}
