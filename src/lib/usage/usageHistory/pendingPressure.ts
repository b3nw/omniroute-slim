/**
 * Memory-pressure hooks for the in-flight pending-request detail pool (#51). Lives next
 * to usageHistory.ts (which sits at its file-size cap) and receives the anchored map and
 * sweep function from it, so it holds no state of its own.
 */
import {
  registerMemoryPressureEvictor,
  registerMemoryStoreInspector,
} from "@omniroute/open-sse/utils/heapPressure.ts";

/** Under heap pressure, pending details older than this are treated as orphaned. */
export const PRESSURE_PENDING_MAX_AGE_MS = 5 * 60 * 1000;

type PendingDetailLike = { streamChunks?: unknown };

export function registerPendingDetailsPressureHooks(
  pendingById: Map<string, PendingDetailLike>,
  sweep: (now: number, maxAgeMs: number) => number,
  cap: number
): void {
  registerMemoryPressureEvictor("usage.pendingDetails", () => {
    sweep(Date.now(), PRESSURE_PENDING_MAX_AGE_MS);
    // Live requests keep their slot; their (up to 384 KiB) stream chunk copies are disposable.
    for (const detail of pendingById.values()) detail.streamChunks = null;
  });
  registerMemoryStoreInspector("usage.pendingById", () => ({ entries: pendingById.size, cap }));
}
