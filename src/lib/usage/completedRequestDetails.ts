import {
  getGlobalSingleton,
  registerMemoryPressureEvictor,
  registerMemoryStoreInspector,
} from "@omniroute/open-sse/utils/heapPressure.ts";
import { getDbInstance } from "../db/core";
import type { PendingRequestDetail } from "./usageHistory";
import { truncatePendingPreview } from "./usageHistory/helpers";

const COMPLETED_DETAIL_TTL_MS = 120_000;
const MAX_COMPLETED_DETAILS = 256;
/**
 * JON-562: completed details are a short-lived dashboard bridge, not a second payload store.
 * The 16 MiB estimated cache payload budget keeps room for normal bridge entries while bounding
 * the strings and object fields this module accounts for. It is not a process-memory ceiling.
 */
export const MAX_COMPLETED_DETAILS_BYTES = 16 * 1024 * 1024;
/** #13621: stream diagnostics are a dashboard preview, so each stage keeps a bounded chunk count. */
const MAX_COMPLETED_STREAM_CHUNKS_PER_STAGE = 64;
// Max distance between a persisted row's timestamp and a correlation-fallback candidate.
const CORRELATION_FALLBACK_WINDOW_MS = 5_000;

// #51: anchored on globalThis so sibling Next.js route chunks share ONE set of maps (and
// timers, and byte accounting) instead of each retaining its own payload-heavy details.
const state = getGlobalSingleton("omniroute.usage.completedDetails", () => ({
  completedDetails: new Map<string, PendingRequestDetail>(),
  completedDetailAliases: new Map<string, string>(),
  callLogByDetailId: new Map<string, string>(),
  detailPairDelta: new Map<string, number>(),
  completedDetailTimers: new Map<string, ReturnType<typeof setTimeout>>(),
  completedDetailBytes: new Map<string, number>(),
  totalCompletedDetailBytes: 0,
}));
const {
  completedDetails,
  completedDetailAliases,
  callLogByDetailId,
  detailPairDelta,
  completedDetailTimers,
  completedDetailBytes,
} = state;

function estimateRetainedBytes(value: unknown, seen = new WeakSet<object>()): number {
  if (value === null || value === undefined) return 0;
  if (typeof value === "string") return Buffer.byteLength(value, "utf8");
  if (typeof value === "number" || typeof value === "bigint") return 8;
  if (typeof value === "boolean") return 4;
  if (typeof value !== "object" || seen.has(value)) return 0;
  seen.add(value);

  if (Array.isArray(value)) {
    return 32 + value.reduce((total, entry) => total + estimateRetainedBytes(entry, seen), 0);
  }

  let bytes = 64;
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    bytes += Buffer.byteLength(key, "utf8") + estimateRetainedBytes(entry, seen);
  }
  return bytes;
}

function capStreamChunkList(values?: string[]): string[] | undefined {
  if (!values || values.length <= MAX_COMPLETED_STREAM_CHUNKS_PER_STAGE) return values;
  const kept = values.slice(0, MAX_COMPLETED_STREAM_CHUNKS_PER_STAGE);
  kept.push(`[TRUNCATED_STREAM_CHUNKS: ${values.length - MAX_COMPLETED_STREAM_CHUNKS_PER_STAGE}]`);
  return kept;
}

function capStreamChunks(detail: PendingRequestDetail): PendingRequestDetail {
  const chunks = detail.streamChunks;
  if (!chunks) return detail;
  const capped = { ...chunks };
  for (const stage of ["provider", "openai", "client"] as const) {
    if (capped[stage]) capped[stage] = capStreamChunkList(capped[stage]);
  }
  return { ...detail, streamChunks: capped };
}

function deleteCompletedDetail(id: string) {
  completedDetails.delete(id);
  state.totalCompletedDetailBytes = Math.max(
    0,
    state.totalCompletedDetailBytes - (completedDetailBytes.get(id) ?? 0)
  );
  completedDetailBytes.delete(id);
  const existingTimer = completedDetailTimers.get(id);
  if (existingTimer) {
    clearTimeout(existingTimer);
    completedDetailTimers.delete(id);
  }
  const aliasedCallLogId = callLogByDetailId.get(id);
  if (aliasedCallLogId) {
    completedDetailAliases.delete(aliasedCallLogId);
    callLogByDetailId.delete(id);
  }
  detailPairDelta.delete(id);
}

function trimCompletedDetails() {
  while (
    completedDetails.size > MAX_COMPLETED_DETAILS ||
    state.totalCompletedDetailBytes > MAX_COMPLETED_DETAILS_BYTES
  ) {
    const oldestId = completedDetails.keys().next().value;
    if (!oldestId) break;
    deleteCompletedDetail(oldestId);
  }
}

export function getCompletedDetails(): Map<string, PendingRequestDetail> {
  return completedDetails;
}

/**
 * Read the estimated payload bytes currently accounted to the completed-detail cache.
 * @returns The cache's estimated payload-byte total.
 */
export function getCompletedDetailsByteSize(): number {
  return state.totalCompletedDetailBytes;
}

/**
 * Read the completed-detail cache counters.
 * @returns Entry, cleanup-timer and estimated payload-byte counts.
 */
export function getCompletedDetailsCacheStats(): {
  entries: number;
  cleanupTimers: number;
  bytes: number;
} {
  return {
    entries: completedDetails.size,
    cleanupTimers: completedDetailTimers.size,
    bytes: state.totalCompletedDetailBytes,
  };
}

export function getEstablishedCallLogId(detailId: string): string | undefined {
  return callLogByDetailId.get(detailId);
}

export function getEstablishedPairDelta(detailId: string): number | undefined {
  return detailPairDelta.get(detailId);
}

export function linkCompletedDetailToCallLog(
  callLogId: string,
  detail: PendingRequestDetail | string,
  delta: number = 0
) {
  const detailId = typeof detail === "string" ? detail : detail?.id;
  if (!callLogId || !detailId) return;

  const previousOwner = callLogByDetailId.get(detailId);
  if (previousOwner && previousOwner !== callLogId) {
    completedDetailAliases.delete(previousOwner);
  }

  const previousDetailId = completedDetailAliases.get(callLogId);
  if (previousDetailId && previousDetailId !== detailId) {
    callLogByDetailId.delete(previousDetailId);
    detailPairDelta.delete(previousDetailId);
  }

  completedDetailAliases.set(callLogId, detailId);
  callLogByDetailId.set(detailId, callLogId);
  detailPairDelta.set(detailId, delta);
  while (completedDetailAliases.size > MAX_COMPLETED_DETAILS) {
    const oldest = completedDetailAliases.keys().next().value;
    if (!oldest) break;
    const oldestDetailId = completedDetailAliases.get(oldest);
    completedDetailAliases.delete(oldest);
    if (oldestDetailId && callLogByDetailId.get(oldestDetailId) === oldest) {
      callLogByDetailId.delete(oldestDetailId);
      detailPairDelta.delete(oldestDetailId);
    }
  }
}

/**
 * Store a detached completed-request preview.
 * @param input - Completed request detail to cap, detach and cache.
 * @returns `true` only when the entry remains cached after count and byte-budget eviction.
 */
export function storeCompletedDetail(input: PendingRequestDetail): boolean {
  const detail = capStreamChunks(input);
  if (estimateRetainedBytes(detail) > MAX_COMPLETED_DETAILS_BYTES) {
    deleteCompletedDetail(detail.id);
    return false;
  }

  // A structured clone gives the cache its own storage: nothing it holds (sliced strings,
  // nested request objects, the stream-chunk arrays) can keep the caller's pending graph alive.
  let detached: PendingRequestDetail;
  try {
    detached = structuredClone(detail);
  } catch {
    // An uncloneable value must not throw out of request finalization (the caller still has
    // to release the pending slot); the dashboard bridge just skips this entry.
    deleteCompletedDetail(detail.id);
    return false;
  }
  const detachedBytes = estimateRetainedBytes(detached);
  state.totalCompletedDetailBytes -= completedDetailBytes.get(detail.id) ?? 0;
  completedDetails.set(detail.id, detached);
  completedDetailBytes.set(detail.id, detachedBytes);
  state.totalCompletedDetailBytes += detachedBytes;
  trimCompletedDetails();
  return completedDetails.has(detail.id);
}

/**
 * Arm (or re-arm) the TTL cleanup timer for a cached completed detail.
 * @param id - Completed detail id; a no-op unless that id is currently cached, so a rejected
 *   or already-evicted entry never holds a timer that no cache bound can reach (#51).
 */
export function scheduleCompletedDetailCleanup(id: string) {
  if (!completedDetails.has(id)) return;
  const existingTimer = completedDetailTimers.get(id);
  if (existingTimer) clearTimeout(existingTimer);
  const timer = setTimeout(() => {
    deleteCompletedDetail(id);
  }, COMPLETED_DETAIL_TTL_MS);
  timer.unref?.();
  completedDetailTimers.set(id, timer);
}

/**
 * Identity shared by a persisted call-log row and the in-memory copy of the same
 * request. Deliberately excludes `connectionId`: the in-memory detail keeps the
 * starting account while the persisted row stores the post-rotation one. Returns
 * null without a correlationId so rows are never matched on a missing correlation.
 */
export function callLogCorrelationKey(row: {
  correlationId?: string | null;
  model?: string | null;
  provider?: string | null;
}): string | null {
  if (!row?.correlationId) return null;
  return `${row.correlationId}\u0000${row.model || ""}\u0000${row.provider || ""}`;
}

/**
 * Effective status of a completed detail: the recorded status, else 502 for an
 * error, else 200 when a response payload was captured, else null (unknown).
 */
export function resolveDetailStatus(detail: any): number | null {
  if (typeof detail?.status === "number") return detail.status;
  if (detail?.error || detail?.errorCode) return 502;
  return detail?.clientResponse || detail?.providerResponse ? 200 : null;
}

/**
 * Finds the in-memory completed detail backing a persisted call-log row. Matches on
 * the detail id, then on `callLogId` against the row id, then on `callLogId` against the
 * persisted correlationId (standard requests persist the attempt traceId there). Only
 * details without a `callLogId` fall through to the correlation key: a detail linked to
 * a different attempt is never borrowed (#14474). Retry attempts can share a
 * correlation key, so fallback candidates must have a matching status (when the persisted status is known; an unresolvable detail status is declined
 * rather than treated as a wildcard) and a request time close to the persisted timestamp
 * (when known); an ambiguous or empty match is declined rather than returning another
 * attempt's payloads.
 */
export function findCompletedDetailForCallLog(
  id: string,
  persisted?: {
    correlationId?: string | null;
    model?: string | null;
    provider?: string | null;
    status?: number | null;
    timestamp?: string | number | null;
  } | null
): PendingRequestDetail | undefined {
  const direct = completedDetails.get(id);
  if (direct) return direct;
  const aliasedId = completedDetailAliases.get(id);
  if (aliasedId) {
    const aliased = completedDetails.get(aliasedId);
    if (aliased && callLogByDetailId.get(aliasedId) === id) {
      return aliased;
    }
    completedDetailAliases.delete(id);
    if (callLogByDetailId.get(aliasedId) === id) {
      callLogByDetailId.delete(aliasedId);
      detailPairDelta.delete(aliasedId);
    }
  }
  const key = persisted ? callLogCorrelationKey(persisted) : null;
  const rawTime = persisted?.timestamp;
  const persistedTime =
    typeof rawTime === "number"
      ? rawTime
      : typeof rawTime === "string" && rawTime
        ? Date.parse(rawTime)
        : NaN;
  const candidates: PendingRequestDetail[] = [];
  const traceMatches: PendingRequestDetail[] = [];
  for (const detail of completedDetails.values()) {
    if (detail.callLogId === id) return detail;

    // If this detail is already owned by another persisted row, do not borrow it.
    const establishedOwner = callLogByDetailId.get(detail.id);
    if (establishedOwner && establishedOwner !== id) continue;

    const detailStatus = resolveDetailStatus(detail);
    const detailTime =
      typeof detail.completedAt === "number" ? detail.completedAt : detail.startedAt;
    const statusCompatible =
      typeof persisted?.status !== "number" || detailStatus === persisted.status;
    const timeCompatible =
      !Number.isFinite(persistedTime) ||
      Math.abs(detailTime - persistedTime) <= CORRELATION_FALLBACK_WINDOW_MS;

    if (persisted?.correlationId && detail.callLogId === persisted.correlationId) {
      if (statusCompatible && timeCompatible) {
        traceMatches.push(detail);
      }
      continue;
    }
    // A detail carrying a differing callLogId belongs to another attempt; a shared
    // correlation key, status, and time window cannot establish attempt identity.
    if (detail.callLogId) continue;
    if (key && callLogCorrelationKey(detail) === key && statusCompatible && timeCompatible) {
      candidates.push(detail);
    }
  }
  if (traceMatches.length === 1) return traceMatches[0];
  if (traceMatches.length > 1) return undefined;
  return candidates.length === 1 ? candidates[0] : undefined;
}

export function clearCompletedDetails() {
  for (const timer of completedDetailTimers.values()) clearTimeout(timer);
  completedDetailTimers.clear();
  completedDetails.clear();
  completedDetailBytes.clear();
  state.totalCompletedDetailBytes = 0;
  completedDetailAliases.clear();
  callLogByDetailId.clear();
  detailPairDelta.clear();
}

// Disposable dashboard cache: the persisted call_logs rows + artifacts stay authoritative.
registerMemoryPressureEvictor("usage.completedRequestDetails", clearCompletedDetails);
registerMemoryStoreInspector("usage.completedDetails", () => ({
  entries: completedDetails.size,
  bytes: state.totalCompletedDetailBytes,
  cap: MAX_COMPLETED_DETAILS,
}));

export function maybeEnrichCompletedDetail(updated: PendingRequestDetail, connectionId: string) {
  void (async () => {
    try {
      const missingProvider =
        updated.providerResponse === undefined || updated.providerResponse === null;
      const missingClient = updated.clientResponse === undefined || updated.clientResponse === null;
      if (!missingProvider && !missingClient) return;

      const db = getDbInstance();
      const sinceIso = new Date(Date.now() - 30_000).toISOString();
      const rows = db
        .prepare(
          `SELECT artifact_relpath FROM call_logs WHERE connection_id = ? AND model = ? AND timestamp >= ? ORDER BY timestamp DESC LIMIT 5`
        )
        .all(connectionId, updated.model, sinceIso) as Array<{ artifact_relpath: string | null }>;
      for (const row of rows) {
        if (!row.artifact_relpath) continue;
        const { readCallArtifact } = await import("./callLogArtifacts");
        const art = readCallArtifact(row.artifact_relpath);
        if (art.state !== "ready" || !art.artifact) continue;
        const pipeline = art.artifact.pipeline as
          { providerResponse?: unknown; clientResponse?: unknown } | undefined;
        // #51: keep only a bounded preview in RAM — the artifact (up to 512 KiB) stays on disk.
        if (missingProvider && pipeline?.providerResponse) {
          updated.providerResponse = truncatePendingPreview(pipeline.providerResponse);
        }
        if (missingClient && pipeline?.clientResponse) {
          updated.clientResponse = truncatePendingPreview(pipeline.clientResponse);
        }
        if (
          (missingProvider && art.artifact.responseBody) ||
          (missingClient && art.artifact.responseBody)
        ) {
          const responsePreview = truncatePendingPreview(art.artifact.responseBody);
          if (missingProvider) updated.providerResponse = responsePreview;
          if (missingClient) updated.clientResponse = responsePreview;
        }
        if (updated.providerResponse || updated.clientResponse) {
          // The finalized request is backed by its artifact now; drop the stream chunk copy.
          updated.streamChunks = null;
          if (completedDetails.has(updated.id)) storeCompletedDetail(updated);
          break;
        }
      }
    } catch (e) {
      try {
        console.warn(
          "[usageHistory] failed to enrich completed detail from artifacts:",
          e && (e.message || e)
        );
      } catch {}
    }
  })();
}
