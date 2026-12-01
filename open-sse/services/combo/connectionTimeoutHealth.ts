/**
 * Rolling per-connection timeout health for combo ordering.
 *
 * A connection that keeps stalling before its first byte (504/524) should stop
 * being placed at the head of prompt-cache-affinity orderings: every request
 * that lands on it burns a full first-byte deadline before failing over. Strikes
 * decay after DECAY_MS of quiet and are cleared by the first success, so a
 * demoted connection recovers on its own. Demotion only reorders — callers keep
 * demoted targets as a fail-open backstop.
 */
import { registerMemoryPressureEvictor } from "../../utils/heapPressure.ts";

const MAX_ENTRIES = 1024;
const DECAY_MS = 5 * 60 * 1000;
export const CONNECTION_TIMEOUT_DEMOTION_STRIKES = 2;

type TimeoutHealthEntry = { consecutiveTimeouts: number; lastTimeoutAt: number };

// Anchored on globalThis so every Next.js route chunk shares one strike table.
const STATE_KEY = Symbol.for("omniroute.connectionTimeoutHealth");
const strikes = ((globalThis as Record<symbol, unknown>)[STATE_KEY] ??= new Map<
  string,
  TimeoutHealthEntry
>()) as Map<string, TimeoutHealthEntry>;

registerMemoryPressureEvictor("combo.connectionTimeoutHealth", () => strikes.clear());

function readLive(connectionId: string, now: number): TimeoutHealthEntry | null {
  const entry = strikes.get(connectionId);
  if (!entry) return null;
  if (now - entry.lastTimeoutAt > DECAY_MS) {
    strikes.delete(connectionId);
    return null;
  }
  return entry;
}

/** Record a pre-output timeout (504/524) against a connection. Returns the consecutive count. */
export function recordConnectionTimeoutStrike(
  connectionId: string | null | undefined,
  now = Date.now()
): number {
  if (!connectionId) return 0;
  const consecutiveTimeouts = (readLive(connectionId, now)?.consecutiveTimeouts ?? 0) + 1;
  // Re-insert so Map iteration order tracks recency for FIFO eviction.
  strikes.delete(connectionId);
  strikes.set(connectionId, { consecutiveTimeouts, lastTimeoutAt: now });
  while (strikes.size > MAX_ENTRIES) {
    const oldest = strikes.keys().next().value;
    if (oldest === undefined) break;
    strikes.delete(oldest);
  }
  return consecutiveTimeouts;
}

/** Clear a connection's strikes after a successful upstream response. */
export function clearConnectionTimeoutStrikes(connectionId: string | null | undefined): void {
  if (connectionId) strikes.delete(connectionId);
}

/** True when the connection has `threshold`+ consecutive, non-decayed timeouts. */
export function isConnectionTimeoutDemoted(
  connectionId: string | null | undefined,
  threshold = CONNECTION_TIMEOUT_DEMOTION_STRIKES,
  now = Date.now()
): boolean {
  if (!connectionId) return false;
  return (readLive(connectionId, now)?.consecutiveTimeouts ?? 0) >= threshold;
}

export function resetConnectionTimeoutHealthForTests(): void {
  strikes.clear();
}
