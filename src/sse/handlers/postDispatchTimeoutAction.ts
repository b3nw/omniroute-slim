/**
 * Post-dispatch failure decision for single-model chat (pure, unit-testable).
 *
 * Two disjoint rotation paths:
 * - Cooldown fallback (`shouldFallback`, connection marked unavailable): the #6219
 *   path. A transient 504/524 strikes the sticky pin (2nd consecutive strike evicts);
 *   any other failure evicts it outright.
 * - Upstream pre-output timeout (`skipConnectionDisable` + provider first-byte /
 *   pre-response deadline): no cooldown, but the connection and the sticky pin take a
 *   timeout strike. Combo / forced / emergency paths return the 504 so combo
 *   orchestration fails over with its own budget; a standalone request rotates to at
 *   most one peer.
 */

/** Standalone single-model requests rotate to at most this many peers on a timeout. */
export const MAX_TIMEOUT_ONLY_ROTATIONS = 1;

export type PostDispatchTimeoutInput = {
  shouldFallback: boolean;
  /** Result of `isUpstreamPreOutputTimeoutResult` AND `skipConnectionDisable`. */
  upstreamPreOutputTimeout: boolean;
  /** Result of `isTimeoutEvictionResult` (#6219 strike-vs-evict selector). */
  timeoutEviction: boolean;
  hasSessionAffinityKey: boolean;
  isCombo: boolean;
  comboName: string | null | undefined;
  emergencyFallbackTried: boolean;
  hasForcedConnection: boolean;
  isClaude55EntitlementDenial: boolean;
  timeoutOnlyRotations: number;
};

export type PostDispatchTimeoutAction = {
  recordConnectionStrike: boolean;
  pinAction: "timeout_strike" | "evict" | null;
  /**
   * - `rotate`: cooldown fallback to another account.
   * - `timeout_rotate`: standalone timeout rotation to one peer (caller keeps the 504).
   * - `return_timeout`: return the timeout response as-is (no provider breaker trip).
   * - `terminal`: ordinary terminal failure (provider breaker check, then return).
   */
  next: "rotate" | "timeout_rotate" | "return_timeout" | "terminal";
};

export function decidePostDispatchTimeoutAction(
  input: PostDispatchTimeoutInput
): PostDispatchTimeoutAction {
  if (input.upstreamPreOutputTimeout) {
    const pinAction = input.hasSessionAffinityKey ? "timeout_strike" : null;
    const orchestrated =
      input.isCombo ||
      Boolean(input.comboName) ||
      input.emergencyFallbackTried ||
      input.hasForcedConnection;
    const canRotate = !orchestrated && input.timeoutOnlyRotations < MAX_TIMEOUT_ONLY_ROTATIONS;
    return {
      recordConnectionStrike: true,
      pinAction,
      next: canRotate ? "timeout_rotate" : "return_timeout",
    };
  }

  if (input.shouldFallback) {
    return {
      recordConnectionStrike: input.timeoutEviction,
      pinAction: input.hasSessionAffinityKey
        ? input.timeoutEviction
          ? "timeout_strike"
          : "evict"
        : null,
      next: !input.hasForcedConnection || input.isClaude55EntitlementDenial ? "rotate" : "terminal",
    };
  }

  return { recordConnectionStrike: false, pinAction: null, next: "terminal" };
}

/**
 * Holds the timed-out 504 across a standalone timeout-only rotation. It is held only
 * between that rotation and the next credential selection, so a held response always
 * means the rotation was timeout-only (no cooldown):
 * - no peer available → `take()` returns it as-is (typed 504 + selected connection
 *   header) instead of a no-credentials error;
 * - a peer was selected → `discard()` cancels its unused body.
 */
export function createTimeoutEvictionResponseHolder() {
  let held: Response | null = null;
  const discard = () => {
    held?.body?.cancel().catch(() => {});
    held = null;
  };
  return {
    hold(response: Response) {
      if (held && held !== response) discard();
      held = response;
    },
    discard,
    take(): Response | null {
      const response = held;
      held = null;
      return response;
    },
    get pending(): boolean {
      return held !== null;
    },
  };
}
