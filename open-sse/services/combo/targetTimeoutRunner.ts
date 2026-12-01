/**
 * Wrap a single-model dispatch with a per-target timeout that aborts and falls back.
 *
 * Extracted from handleComboChat's `handleSingleModelWithTimeout` closure (combo.ts).
 * A locally expired timer aborts that target and returns a typed 504 response so the Combo
 * can fall back without treating OmniRoute's own deadline as a provider-connection failure.
 * The per-model abort signal still comes from the target (`target.modelAbortSignal`), so
 * the outer request signal is intentionally NOT a dependency here.
 *
 * See _tasks/superpowers/plans/2026-07-03-blocoJ-combo-hotpath-decomposition.md (Task 1).
 */
import { buildErrorBody, errorResponse, sanitizeErrorMessage } from "../../utils/error.ts";
import {
  COMBO_PER_MODEL_TIMEOUT_REASON,
  getComboTargetSelectedConnection,
  registerComboTargetTimeoutDisarm,
  resolveParentAbortReason,
  trackComboTargetSelectedConnection,
} from "./comboAbortReasons.ts";
import { recordConnectionTimeoutStrike } from "./connectionTimeoutHealth.ts";
import type { HandleSingleModel, SingleModelTarget, ComboLogger } from "./types.ts";

/** Stable internal classification for OmniRoute's own combo per-target timer. */
export const COMBO_TARGET_TIMEOUT_CODE = "combo_target_timeout";

/**
 * Diagnostic: track recent combo-per-model-timeout abort errors so an
 * unhandledRejection handler can attribute the stack trace to a specific model
 * and timeout value. Ring buffer of 4 — concurrent per-model timeouts are rare
 * but possible (e.g. hedge + per-target timeout on different targets).
 */
const CONTEXT_RING_SIZE = 4;
const lastTimeoutContexts: Array<{
  modelStr: string;
  timeoutMs: number;
  abortError: Error;
  timestamp: number;
}> = [];
let contextRingIndex = 0;

function recordTimeoutContext(ctx: {
  modelStr: string;
  timeoutMs: number;
  abortError: Error;
  timestamp: number;
}): void {
  if (lastTimeoutContexts.length < CONTEXT_RING_SIZE) {
    lastTimeoutContexts.push(ctx);
  } else {
    lastTimeoutContexts[contextRingIndex] = ctx;
    contextRingIndex = (contextRingIndex + 1) % CONTEXT_RING_SIZE;
  }
}

/** Retrieve (and clear) all pending combo-per-model-timeout diagnostic contexts. */
export function drainLastTimeoutContexts(): typeof lastTimeoutContexts {
  const out = lastTimeoutContexts.splice(0);
  contextRingIndex = 0;
  return out;
}

/**
 * Install a persistent unhandledRejection listener that logs combo-per-model-timeout
 * diagnostics. Call once at module load. The listener stays installed permanently —
 * it only acts on combo-per-model-timeout rejections and returns early for everything
 * else, so there is no handler leak and no remove/re-install race window.
 */
let diagnosticInstalled = false;
function ensureDiagnosticListener(): void {
  if (diagnosticInstalled) return;
  diagnosticInstalled = true;
  process.on("unhandledRejection", (reason: unknown) => {
    try {
      const isComboTimeout =
        reason instanceof Error && reason.message === COMBO_PER_MODEL_TIMEOUT_REASON;
      if (!isComboTimeout) return;
      const contexts = drainLastTimeoutContexts();
      // Log the full stack trace so the next production incident is diagnosable.
      // Without this, Node's default unhandledRejection warning shows only
      // "Error: combo-per-model-timeout" with no caller context.
      const summary =
        contexts.length > 0
          ? contexts.map((c) => `  model=${c.modelStr} timeout=${c.timeoutMs}ms`).join("\n")
          : "  (no context recorded)";
      console.error(
        "[COMBO-TIMEOUT-DIAGNOSTIC] unhandledRejection from combo per-model timeout.\n" +
          `${summary}\n` +
          `  abortError stack:\n${reason.stack ?? reason}`
      );
    } catch {
      // Diagnostic logging failed — never let this break the process.
    }
  });
}

function normalizeFiniteBudget(resolved: number | undefined, fallback: number): number {
  return typeof resolved === "number" && Number.isFinite(resolved) ? resolved : fallback;
}

function resolveTargetTimeoutBudgets(params: {
  body: Record<string, unknown>;
  startupMs: number;
  nonStreamingMs: number;
}): { startupMs: number; nonStreamingCompletionMs: number; initialMs: number } {
  const { body, startupMs, nonStreamingMs } = params;
  const isNonStreaming = body?.stream !== true;
  const nonStreamingCompletionMs = isNonStreaming && nonStreamingMs > 0 ? nonStreamingMs : 0;

  if (startupMs <= 0 && nonStreamingCompletionMs <= 0) {
    return { startupMs, nonStreamingCompletionMs: 0, initialMs: 0 };
  }
  if (startupMs <= 0) {
    return { startupMs, nonStreamingCompletionMs, initialMs: nonStreamingCompletionMs };
  }
  const initialMs =
    nonStreamingCompletionMs > 0 ? Math.min(startupMs, nonStreamingCompletionMs) : startupMs;
  return { startupMs, nonStreamingCompletionMs, initialMs };
}

function buildComboTargetTimeoutResponse(
  modelStr: string,
  timeoutSignal: AbortSignal,
  phase: "startup" | "non-streaming"
): Response {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  const selectedConnectionId = getComboTargetSelectedConnection(timeoutSignal);
  if (selectedConnectionId) {
    headers["X-OmniRoute-Selected-Connection-Id"] = selectedConnectionId;
    // chat.ts only sees this abort as a 499 (no strike there), so the combo timer owns
    // the strike for a connection that stalled before its first byte; chat.ts clears it
    // on the next success. A completion timeout after the response started is a slow
    // generation, not a stalled connection, so it never strikes.
    if (phase === "startup") recordConnectionTimeoutStrike(selectedConnectionId);
  }
  return new Response(
    JSON.stringify(
      buildErrorBody(504, sanitizeErrorMessage(`Model ${modelStr} timed out`), undefined, {
        type: COMBO_TARGET_TIMEOUT_CODE,
        code: COMBO_TARGET_TIMEOUT_CODE,
      })
    ),
    { status: 504, headers }
  );
}

export function buildTargetTimeoutRunner(deps: {
  handleSingleModel: HandleSingleModel;
  comboTargetTimeoutMs: number;
  comboNonStreamingTargetTimeoutMs?: number;
  log: ComboLogger;
  resolveTargetTimeoutMs?: (
    target?: SingleModelTarget
  ) => Promise<number | undefined> | number | undefined;
  resolveNonStreamingTargetTimeoutMs?: (
    target?: SingleModelTarget
  ) => Promise<number | undefined> | number | undefined;
}): (
  b: Record<string, unknown>,
  modelStr: string,
  target?: SingleModelTarget
) => Promise<Response> {
  const {
    handleSingleModel,
    comboTargetTimeoutMs,
    comboNonStreamingTargetTimeoutMs = 0,
    log,
    resolveTargetTimeoutMs,
    resolveNonStreamingTargetTimeoutMs,
  } = deps;
  ensureDiagnosticListener();
  return async (
    b: Record<string, unknown>,
    modelStr: string,
    target?: SingleModelTarget
  ): Promise<Response> => {
    const resolvedTimeoutMs = await resolveTargetTimeoutMs?.(target);
    const effectiveTimeoutMs = normalizeFiniteBudget(resolvedTimeoutMs, comboTargetTimeoutMs);
    const isNonStreaming = b?.stream !== true;
    const resolvedNonStreamingMs = isNonStreaming
      ? await resolveNonStreamingTargetTimeoutMs?.(target)
      : undefined;
    const effectiveNonStreamingMs = isNonStreaming
      ? normalizeFiniteBudget(resolvedNonStreamingMs, comboNonStreamingTargetTimeoutMs)
      : 0;
    const budgets = resolveTargetTimeoutBudgets({
      body: b,
      startupMs: effectiveTimeoutMs,
      nonStreamingMs: effectiveNonStreamingMs,
    });

    if (budgets.initialMs <= 0) {
      // G3 (silent-stop fix): a disabled per-model timeout means a hung upstream
      // stalls the target until the combo loop safety timer (COMBO_LOOP_SAFETY_TIMEOUT_MS)
      // force-terminates — surface that dependency instead of silently running bare.
      log.warn(
        "COMBO",
        `Per-model combo timeout is DISABLED (effectiveTimeoutMs=${effectiveTimeoutMs}) for ${modelStr} — a hung upstream will hang this target until the combo loop safety timeout`
      );
      return handleSingleModel(b, modelStr, target).catch((err) =>
        errorResponse(502, err?.message ?? "Upstream model error")
      );
    }

    const timeoutController = new AbortController();
    trackComboTargetSelectedConnection(timeoutController.signal);
    const targetStartMs = Date.now();
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    let startupDisarmed = false;
    const timeoutPromise = new Promise<Response>((resolve) => {
      const triggerTimeout = (budgetMs: number, phase: "startup" | "non-streaming") => {
        if (timedOut) return;
        timedOut = true;
        timeoutId = undefined;
        const abortErr = new Error(COMBO_PER_MODEL_TIMEOUT_REASON);
        recordTimeoutContext({
          modelStr,
          timeoutMs: budgetMs,
          abortError: abortErr,
          timestamp: Date.now(),
        });
        const phaseLabel = phase === "non-streaming" ? " non-streaming" : "";
        log.warn(
          "COMBO",
          `Model ${modelStr} exceeded ${budgetMs}ms${phaseLabel} timeout — falling back`
        );
        timeoutController.abort(abortErr);
        // HTTP 504 (not proprietary 524): this is OmniRoute's own per-target timer.
        // Typed as combo_target_timeout so request-scoped classification can keep the
        // connection eligible for fallback instead of treating it like Cloudflare 524
        // or a genuine upstream gateway timeout.
        // Attribute the timeout to the connection actually dispatched (recorded by the
        // chat path on a signal derived from ours), not the target's resolved one — a
        // session-affinity pin swap can make those differ (#5903).
        // Strike only when no response had started yet: the initial timer can carry the
        // non-streaming budget (when it is the shorter one) but still fires pre-first-byte.
        resolve(
          buildComboTargetTimeoutResponse(
            modelStr,
            timeoutController.signal,
            startupDisarmed ? "non-streaming" : "startup"
          )
        );
      };

      const initialPhase =
        budgets.startupMs <= 0 ||
        (budgets.nonStreamingCompletionMs > 0 &&
          budgets.nonStreamingCompletionMs <= budgets.startupMs)
          ? "non-streaming"
          : "startup";
      timeoutId = setTimeout(
        () => triggerTimeout(budgets.initialMs, initialPhase),
        budgets.initialMs
      );

      // Once the upstream response has started (disarmComboTargetTimeout on a signal
      // derived from timeoutController.signal), clear the startup timer. Streaming
      // requests (or combos with nonStreamingTargetTimeoutMs=0) finish disarming here;
      // non-streaming requests with a completion budget re-arm for the remaining
      // wall-clock completion window so slow forced-SSE streams still fail over on time.
      registerComboTargetTimeoutDisarm(timeoutController.signal, () => {
        if (timedOut || startupDisarmed) return;
        startupDisarmed = true;
        if (timeoutId !== undefined) {
          clearTimeout(timeoutId);
          timeoutId = undefined;
        }
        if (budgets.nonStreamingCompletionMs <= 0) return;

        const remainingMs = Math.max(
          0,
          budgets.nonStreamingCompletionMs - (Date.now() - targetStartMs)
        );
        if (remainingMs <= 0) {
          triggerTimeout(budgets.nonStreamingCompletionMs, "non-streaming");
          return;
        }
        timeoutId = setTimeout(
          () => triggerTimeout(budgets.nonStreamingCompletionMs, "non-streaming"),
          remainingMs
        );
      });
    });
    const targetWithSignal = {
      ...(target ?? {}),
      modelAbortSignal: timeoutController.signal,
    };
    const parentHedgeSignal = target?.modelAbortSignal ?? null;
    let onParentHedgeAbort: (() => void) | null = null;
    if (parentHedgeSignal) {
      // A combo global-timeout abort keeps its reason (not "hedge-cancelled") so
      // downstream classification sees OmniRoute's own deadline, not a hedge loss.
      if (parentHedgeSignal.aborted) {
        timeoutController.abort(resolveParentAbortReason(parentHedgeSignal));
      } else {
        onParentHedgeAbort = () => {
          timeoutController.abort(resolveParentAbortReason(parentHedgeSignal));
        };
        parentHedgeSignal.addEventListener("abort", onParentHedgeAbort, { once: true });
      }
    }
    try {
      // Both branches of the race resolve (never reject): the inner
      // handleSingleModel call has a .catch() that converts rejections into
      // responses, and timeoutPromise always resolves. A defensive outer
      // .catch() guards against unexpected throws in the .catch() handler
      // itself (e.g. a broken Error.prototype.message getter) — without
      // this, such a throw would surface as an unhandledRejection tagged
      // "combo-per-model-timeout" in production logs.
      return await Promise.race([
        handleSingleModel(b, modelStr, targetWithSignal)
          .then((res) => {
            // #51: the timeout already won, so nobody reads this late Response. Cancel its
            // body now — otherwise the undici socket + SSE pipeline stay alive until EOF.
            if (timedOut) void res?.body?.cancel().catch(() => {});
            return res;
          })
          .catch((err) => {
            if (timedOut) {
              // Inner call rejected because we aborted it. The synthetic 504 from
              // timeoutPromise already wins the race; return an empty response so
              // the loser branch resolves cleanly without leaking err.message.
              return new Response(null, { status: 599 });
            }
            return errorResponse(502, err?.message ?? "Upstream model error");
          }),
        timeoutPromise,
      ]).catch((raceErr) => {
        // Defensive: should never fire — both race branches always resolve.
        // Include the error message so the root cause is not masked.
        const detail = raceErr instanceof Error ? raceErr.message : String(raceErr);
        log.error?.(
          "COMBO",
          `Unexpected rejection in combo timeout race for ${modelStr}: ${detail}`
        );
        return errorResponse(502, `Combo timeout dispatch error: ${detail}`);
      });
    } finally {
      clearTimeout(timeoutId);
      if (parentHedgeSignal && onParentHedgeAbort) {
        parentHedgeSignal.removeEventListener("abort", onParentHedgeAbort);
      }
    }
  };
}
