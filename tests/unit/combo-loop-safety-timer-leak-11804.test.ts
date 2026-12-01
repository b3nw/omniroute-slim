/**
 * #11804 / #51 — the combo loop-safety timer must be cleared on EVERY exit path.
 *
 * `handleComboChatInner` (open-sse/services/combo.ts) arms a
 * `setTimeout(..., loopSafetyMs)` — 10 minutes by default — once per `setTry`, so a
 * combo that never produces a terminal response still answers with a 504 instead of
 * hanging forever. A clear that only ran on the happy path left every error exit
 * (all_targets_skipped, all_accounts_inactive, the aggregated-status return, the global
 * timeout, a set retry) holding a 600 s timer whose closure pins the request body,
 * targets and abort controllers.
 *
 * The structural guards pin the invariant itself ("no exit path may skip the clear"),
 * because driving every terminal branch needs the full provider/credential/DB stack.
 * The behavioural guards cover the success and set-retry exits end to end.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// The behavioural guards drive real combos (LKGP / breaker state), so never touch the real DB.
const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-combo-11804-"));
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.DISABLE_SQLITE_AUTO_BACKUP ??= "true";
process.env.APP_LOG_TO_FILE ||= "false";

const here = path.dirname(fileURLToPath(import.meta.url));
const comboSrc = fs.readFileSync(path.resolve(here, "../../open-sse/services/combo.ts"), "utf8");

const core = await import("../../src/lib/db/core.ts");
const { handleComboChat } = await import("../../open-sse/services/combo.ts");
const { COMBO_LOOP_SAFETY_TIMEOUT_MS } =
  await import("../../open-sse/services/combo/comboPredicates.ts");

const noopLog = { debug() {}, info() {}, warn() {}, error() {} };
const json = { "content-type": "application/json" };

test.before(async () => {
  await core.ensureDbInitialized();
});

test.after(() => {
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test("#11804: the per-setTry loop-safety timer is released in a finally, not only on success", () => {
  assert.match(
    comboSrc,
    /finally\s*\{[^}]*clearTimeout\(loopSafetyTimer\)/s,
    "the setTry loop must clear its safety timer in a finally so every exit path releases it"
  );
  const clears = comboSrc.match(/clearTimeout\(loopSafetyTimer\)/g) ?? [];
  assert.equal(clears.length, 1, "the finally is the single clear — no happy-path-only copy");
  assert.doesNotMatch(
    comboSrc,
    /if \(anySuccess\) \{[^}]*clearTimeout\(/s,
    "a success-only clear must not come back"
  );
});

test("#11804: a function-scope handle backs the per-setTry finally", () => {
  // Anything thrown between arming the timer and the per-setTry `try` would skip that
  // finally; the dispatch-level finally must still reach the timer through this handle.
  assert.match(comboSrc, /activeLoopSafetyTimer = loopSafetyTimer/);
  const declIdx = comboSrc.indexOf("let activeLoopSafetyTimer");
  const loopIdx = comboSrc.indexOf("for (let setTry = 0");
  assert.ok(declIdx > 0, "the function-scope timer handle must be declared");
  assert.ok(
    declIdx < loopIdx,
    "the handle must be declared OUTSIDE the setTry loop, or each iteration rebinds it"
  );
  assert.match(
    comboSrc,
    /try\s*\{\s*return await dispatchWithCooldownRetry\(\);\s*\}\s*finally\s*\{\s*if \(activeLoopSafetyTimer\) clearTimeout\(activeLoopSafetyTimer\);/,
    "the dispatch-level finally must release the published handle"
  );
});

test("#11804: the round-robin safety timer is armed right before its try/finally", () => {
  const armIdx = comboSrc.indexOf("rrLoopSafetyTimer = setTimeout(");
  const tryIdx = comboSrc.indexOf("try {", armIdx);
  assert.ok(armIdx > 0 && tryIdx > armIdx);
  const between = comboSrc.slice(armIdx, tryIdx);
  assert.doesNotMatch(between, /\bawait\b|\breturn\b|\bthrow\b/, "no exit before the try");
  assert.match(
    comboSrc,
    /finally\s*\{\s*if \(rrLoopSafetyTimer\)\s*\{\s*clearTimeout\(rrLoopSafetyTimer\)/,
    "the round-robin loop must clear its safety timer in a finally"
  );
});

test("#11804: the safety timeout itself is preserved (the fix must not disarm the 504)", () => {
  assert.match(comboSrc, /loopSafetyTimer = setTimeout\(/);
  assert.match(comboSrc, /Combo loop safety timeout/);
  assert.match(comboSrc, /rrLoopSafetyTimer = setTimeout\(/);
});

async function countLiveSafetyTimers(run: () => Promise<void>): Promise<number> {
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const live = new Set<unknown>();
  globalThis.setTimeout = ((fn: (...a: unknown[]) => void, ms?: number, ...rest: unknown[]) => {
    const handle = realSetTimeout(fn, ms, ...rest);
    if (ms === COMBO_LOOP_SAFETY_TIMEOUT_MS) live.add(handle);
    return handle;
  }) as unknown as typeof setTimeout;
  globalThis.clearTimeout = ((handle?: Parameters<typeof clearTimeout>[0]) => {
    live.delete(handle);
    realClearTimeout(handle);
  }) as typeof clearTimeout;
  try {
    await run();
    return live.size;
  } finally {
    globalThis.setTimeout = realSetTimeout;
    globalThis.clearTimeout = realClearTimeout;
  }
}

function runCombo(
  name: string,
  models: string[],
  config: Record<string, unknown>,
  okModel: string | null
) {
  return handleComboChat({
    body: {},
    combo: { name, strategy: "priority", models, config },
    handleSingleModel: async (_body: unknown, modelStr: string) =>
      modelStr === okModel
        ? new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), {
            status: 200,
            headers: json,
          })
        : new Response(JSON.stringify({ error: { message: "boom" } }), {
            status: 500,
            headers: json,
          }),
    isModelAvailable: async () => true,
    log: noopLog,
    settings: null,
    relayOptions: null,
    allCombos: null,
  } as unknown as Parameters<typeof handleComboChat>[0]);
}

test("#11804: success and set-retry exits leave no loop-safety timer armed", async () => {
  const live = await countLiveSafetyTimers(async () => {
    const ok = await runCombo(
      "c11804-ok",
      ["p11804a/m", "p11804b/m"],
      { maxRetries: 0, retryDelayMs: 1 },
      "p11804b/m"
    );
    assert.equal(ok.status, 200);
    await ok.text();
    // Two set tries arm two timers; both must be released.
    const failed = await runCombo(
      "c11804-set-retry",
      ["p11804c/m", "p11804d/m"],
      { maxRetries: 0, retryDelayMs: 1, maxSetRetries: 1, setRetryDelayMs: 1 },
      null
    );
    assert.ok(failed.status >= 400, `the exhausted combo fails, got ${failed.status}`);
    await failed.text();
  });
  assert.equal(live, 0, `${live} loop-safety timers still pin combo closures`);
});
