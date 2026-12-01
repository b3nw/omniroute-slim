import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// #52 — under `RestartPolicy: unless-stopped` a same-container restart keeps
// /tmp, so the self-restart state file survived armed with a high failure
// count and the first cold-boot probe of the new boot SIGTERM/SIGKILLed it.
// The state now carries a boot epoch (PID 1 starttime); a mismatched or
// missing epoch resets to unarmed before any counting or signalling.
interface HealthcheckOutcome {
  action: string;
  consecutiveFailures: number;
  armed: boolean;
  signal?: string;
  targetPid?: number;
}

interface HealthcheckModule {
  handleHealthcheckOutcome(opts: {
    ok: boolean;
    error?: unknown;
    env?: Record<string, string>;
    stateFilePath?: string;
    killFn?: (pid: number, signal: string) => boolean;
    nowMs?: () => number;
    stderr?: { write: (s: string) => boolean };
    bootEpoch?: string | null;
  }): HealthcheckOutcome;
  resolveBootEpoch(opts?: {
    statPath?: string;
    readFile?: (file: string, encoding: "utf8") => string;
  }): string | null;
}

const { handleHealthcheckOutcome, resolveBootEpoch } =
  (await import("../../scripts/dev/healthcheck.mjs")) as unknown as HealthcheckModule;

const stateFiles: string[] = [];
function tempStateFile(label: string) {
  const file = path.join(
    os.tmpdir(),
    `omniroute-hc-epoch-${label}-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.json`
  );
  stateFiles.push(file);
  return file;
}

test.after(() => {
  for (const file of stateFiles) fs.rmSync(file, { force: true });
});

const NOW = 1_700_000_000_000;

function harness(
  label: string,
  bootEpoch: string | null,
  { stateFilePath = tempStateFile(label), env = {} as Record<string, string> } = {}
) {
  const kills: Array<{ pid: number; signal: string }> = [];
  const run = (ok: boolean, error?: unknown) =>
    handleHealthcheckOutcome({
      ok,
      error,
      env,
      stateFilePath: env.OMNIROUTE_HEALTHCHECK_STATE_FILE ? undefined : stateFilePath,
      killFn: (pid: number, signal: string) => {
        kills.push({ pid, signal });
        return true;
      },
      nowMs: () => NOW,
      stderr: { write: () => true },
      bootEpoch,
    });
  const readState = () => JSON.parse(fs.readFileSync(stateFilePath, "utf8"));
  return { stateFilePath, kills, run, readState };
}

function writeState(file: string, state: Record<string, unknown>) {
  fs.writeFileSync(file, JSON.stringify(state));
}

const econnrefused = new Error("127.0.0.1: fetch failed (ECONNREFUSED)");
const probeTimeout = new Error("127.0.0.1: The operation was aborted due to timeout");

function procStat(starttime: string, comm = "node") {
  // Fields 3..21 are placeholders; field 22 (starttime) follows them.
  const middle = Array.from({ length: 19 }, (_, i) => String(i + 3)).join(" ");
  return `1 (${comm}) ${middle} ${starttime} 0 0 0\n`;
}

test("stale armed state from a previous boot epoch resets to unarmed with no signal", () => {
  const h = harness("stale", "boot-2");
  writeState(h.stateFilePath, {
    armed: true,
    consecutiveFailures: 5,
    updatedAt: NOW - 30_000,
    bootEpoch: "boot-1",
  });

  for (const err of [econnrefused, probeTimeout, econnrefused, econnrefused, econnrefused]) {
    assert.deepEqual(h.run(false, err), {
      action: "cold_start_unarmed",
      consecutiveFailures: 0,
      armed: false,
    });
  }
  assert.deepEqual(h.kills, []);
  assert.deepEqual(h.readState(), {
    armed: false,
    consecutiveFailures: 0,
    updatedAt: NOW,
    bootEpoch: "boot-2",
  });
});

test("same-epoch escalation is unchanged: arm on 200, SIGTERM on 3rd failure, SIGKILL on 5th", () => {
  const h = harness("same-epoch", "boot-1");
  assert.equal(h.run(true).action, "healthy");
  assert.equal(h.readState().bootEpoch, "boot-1");

  const actions = Array.from({ length: 5 }, () => h.run(false, econnrefused));
  assert.deepEqual(
    actions.map((a: HealthcheckOutcome) => [a.action, a.consecutiveFailures, a.signal]),
    [
      ["unhealthy_counted", 1, undefined],
      ["unhealthy_counted", 2, undefined],
      ["restart_triggered", 3, "SIGTERM"],
      ["restart_triggered", 4, "SIGTERM"],
      ["restart_triggered", 5, "SIGKILL"],
    ]
  );
  assert.deepEqual(h.kills, [
    { pid: 1, signal: "SIGTERM" },
    { pid: 1, signal: "SIGTERM" },
    { pid: 1, signal: "SIGKILL" },
  ]);
});

test("cold-boot ECONNREFUSED right after a self-restart never arms or signals", () => {
  const stateFilePath = tempStateFile("post-restart");
  const bootOne = harness("post-restart", "boot-1", { stateFilePath });
  bootOne.run(true);
  for (let i = 0; i < 5; i++) bootOne.run(false, econnrefused);
  assert.equal(bootOne.kills.at(-1)?.signal, "SIGKILL");
  assert.equal(bootOne.readState().armed, true);

  // Container restarted in place: same state file, new PID 1 starttime.
  const bootTwo = harness("post-restart", "boot-2", { stateFilePath });
  for (let i = 0; i < 8; i++) {
    const r = bootTwo.run(false, econnrefused);
    assert.equal(r.action, "cold_start_unarmed");
    assert.equal(r.armed, false);
    assert.equal(r.consecutiveFailures, 0);
  }
  assert.deepEqual(bootTwo.kills, []);

  // Once the new boot is seen healthy it arms within its own epoch as before.
  assert.equal(bootTwo.run(true).action, "healthy");
  assert.equal(bootTwo.run(false, econnrefused).consecutiveFailures, 1);
});

test("legacy state file without an epoch field is treated as a mismatch", () => {
  for (const currentEpoch of ["boot-1", null]) {
    const h = harness(`legacy-${currentEpoch}`, currentEpoch);
    writeState(h.stateFilePath, { armed: true, consecutiveFailures: 5, updatedAt: NOW - 30_000 });
    const r = h.run(false, econnrefused);
    assert.equal(r.action, "cold_start_unarmed", String(currentEpoch));
    assert.equal(r.consecutiveFailures, 0);
    assert.deepEqual(h.kills, []);
    assert.equal(h.readState().bootEpoch, currentEpoch);
  }
});

test("resolveBootEpoch reads PID 1 starttime (field 22) from /proc/1/stat", () => {
  const reads: string[] = [];
  const readFile = (file: string) => {
    reads.push(file);
    return procStat("987654");
  };
  assert.equal(resolveBootEpoch({ readFile }), "987654");
  assert.deepEqual(reads, ["/proc/1/stat"]);
  // comm may contain spaces and parentheses; parsing anchors on the last ")".
  assert.equal(resolveBootEpoch({ readFile: () => procStat("4242", "tini ) (x y") }), "4242");
  assert.equal(resolveBootEpoch({ statPath: "/x", readFile: () => procStat("7") }), "7");
});

test("resolveBootEpoch returns null for unreadable, corrupt, or absent /proc/1/stat", () => {
  const enoent = () => {
    throw Object.assign(new Error("ENOENT: no such file"), { code: "ENOENT" });
  };
  const eacces = () => {
    throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
  };
  for (const readFile of [
    enoent,
    eacces,
    () => "",
    () => "garbage without parens",
    () => "1 (node) S 0 1",
    () => procStat("not-a-number"),
  ]) {
    assert.equal(resolveBootEpoch({ readFile }), null);
  }
});

test("unknown epoch fails open: no arm, no signal, outcome still reflects health", () => {
  // Stale armed state from a known epoch must not kill a boot whose epoch is unknown.
  const stale = harness("unknown-stale", null);
  writeState(stale.stateFilePath, {
    armed: true,
    consecutiveFailures: 5,
    updatedAt: NOW - 30_000,
    bootEpoch: "boot-1",
  });
  for (let i = 0; i < 5; i++) {
    assert.equal(stale.run(false, econnrefused).action, "cold_start_unarmed");
  }
  assert.deepEqual(stale.kills, []);
  assert.equal(stale.readState().bootEpoch, null);

  // A fresh boot with an unknown epoch never arms on cold-start failures.
  const fresh = harness("unknown-fresh", null);
  for (let i = 0; i < 6; i++) {
    const r = fresh.run(false, probeTimeout);
    assert.equal(r.action, "cold_start_unarmed");
    assert.equal(r.armed, false);
  }
  assert.deepEqual(fresh.kills, []);

  // main() exits 0/1 from the probe result alone; the outcome handler must not
  // throw and still reports a healthy probe as healthy — but never arms.
  assert.deepEqual(fresh.run(true), { action: "healthy", consecutiveFailures: 0, armed: false });
  assert.equal(fresh.readState().armed, false);
  for (let i = 0; i < 6; i++) {
    assert.equal(fresh.run(false, econnrefused).action, "cold_start_unarmed");
  }
  assert.deepEqual(fresh.kills, []);

  // Two unknown epochs cannot prove the same boot: armed state persisted under
  // a `null` epoch (e.g. both boots of a same-container restart failed to read
  // /proc/1/stat) must not carry into the next probe.
  const nullPersisted = harness("unknown-null-persisted", null);
  writeState(nullPersisted.stateFilePath, {
    armed: true,
    consecutiveFailures: 5,
    updatedAt: NOW - 30_000,
    bootEpoch: null,
  });
  for (let i = 0; i < 6; i++) {
    const r = nullPersisted.run(false, econnrefused);
    assert.equal(r.action, "cold_start_unarmed");
    assert.equal(r.consecutiveFailures, 0);
  }
  assert.deepEqual(nullPersisted.kills, []);

  // Even explicit unhealthy reports never accumulate or signal without a known epoch.
  const explicit = harness("unknown-explicit", null, {
    env: { OMNIROUTE_HEALTHCHECK_RESTART_RETRIES: "1" },
  });
  const unhealthy = Object.assign(new Error("503"), { status: 503, body: "unhealthy" });
  for (let i = 0; i < 4; i++) {
    assert.deepEqual(explicit.run(false, unhealthy), {
      action: "unhealthy_counted",
      consecutiveFailures: 1,
      armed: false,
    });
  }
  assert.deepEqual(explicit.kills, []);
});

test("OMNIROUTE_HEALTHCHECK_STATE_FILE override is honoured end-to-end and carries the epoch", () => {
  const overridePath = tempStateFile("env-override");
  const env = { OMNIROUTE_HEALTHCHECK_STATE_FILE: overridePath };
  writeState(overridePath, {
    armed: true,
    consecutiveFailures: 5,
    updatedAt: NOW - 30_000,
    bootEpoch: "boot-1",
  });

  const bootTwo = harness("env-override", "boot-2", { stateFilePath: overridePath, env });
  assert.equal(bootTwo.run(false, econnrefused).action, "cold_start_unarmed");
  assert.deepEqual(bootTwo.kills, []);
  assert.deepEqual(bootTwo.readState(), {
    armed: false,
    consecutiveFailures: 0,
    updatedAt: NOW,
    bootEpoch: "boot-2",
  });

  assert.equal(bootTwo.run(true).action, "healthy");
  assert.deepEqual(bootTwo.readState(), {
    armed: true,
    consecutiveFailures: 0,
    updatedAt: NOW,
    bootEpoch: "boot-2",
  });
  for (let i = 0; i < 3; i++) bootTwo.run(false, econnrefused);
  assert.deepEqual(bootTwo.kills, [{ pid: 1, signal: "SIGTERM" }]);
  assert.equal(bootTwo.readState().consecutiveFailures, 3);
});
