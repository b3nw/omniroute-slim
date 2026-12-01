// Behavioral check for the OMNIROUTE_SESSION_TTL_MIN override. SESSION_TTL_MS is
// read once at module load, so the check runs in a child Node process with a
// clean environment and its own ESM module cache: it neither depends on nor
// pollutes the shared cache when the suite runs with --test-isolation=none.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const SESSION_MANAGER_URL = new URL("../../open-sse/services/sessionManager.ts", import.meta.url)
  .href;

const CHILD_SCRIPT = `
const mod = await import(${JSON.stringify(SESSION_MANAGER_URL)});
let fakeNow = 1_000_000;
Date.now = () => fakeNow;
mod.clearSessions();
mod.touchSession("ttl-env-override");
const afterTouch = mod.getSessionInfo("ttl-env-override") !== null;
fakeNow += 15 * 60 * 1000 + 1; // past the 15-minute default, inside the 45-minute override
const after15 = mod.getSessionInfo("ttl-env-override") !== null;
fakeNow += 31 * 60 * 1000; // now 46+ minutes since touch
const after46 = mod.getSessionInfo("ttl-env-override") !== null;
process.stdout.write(JSON.stringify({ afterTouch, after15, after46 }));
process.exit(0);
`;

test("OMNIROUTE_SESSION_TTL_MIN=45 keeps a session alive at 15 minutes but expires it at 46", () => {
  const res = spawnSync(
    process.execPath,
    ["--import", "tsx/esm", "--input-type=module", "--eval", CHILD_SCRIPT],
    {
      cwd: REPO_ROOT,
      encoding: "utf8",
      timeout: 60_000,
      env: { PATH: process.env.PATH ?? "", OMNIROUTE_SESSION_TTL_MIN: "45" },
    }
  );
  assert.equal(res.status, 0, `child failed: ${res.stderr || String(res.error)}`);

  const result = JSON.parse(res.stdout) as {
    afterTouch: boolean;
    after15: boolean;
    after46: boolean;
  };
  assert.ok(result.afterTouch, "session alive right after touch");
  assert.ok(result.after15, "45-minute override must outlive the 15-minute default");
  assert.equal(result.after46, false, "session must expire past the overridden TTL");
});
