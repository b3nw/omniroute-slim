// Guards the git hook wiring (scripts/git/setup-hooks.mjs + .husky/pre-push):
// `core.hooksPath = .husky/_` made every linked worktree run zero hooks, so a
// push from worktrees/* skipped the maintainer pre-push gate entirely. These
// tests build throwaway repositories + worktrees and drive real `git push
// --dry-run` calls against a local bare remote.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const SETUP_SCRIPT = join(ROOT, "scripts/git/setup-hooks.mjs");
const HUSKY_PRE_PUSH = join(ROOT, ".husky/pre-push");

// Stand-in for the maintainer gate: records its argv and every stdin line.
const MOCK_GATE = `#!/usr/bin/env bash
log="$(dirname "$0")/gate.log"
lines=0
while IFS= read -r _line; do lines=$((lines + 1)); done
printf 'args=%s\\nlines=%s\\n' "$*" "$lines" >> "$log"
exit "\${MOCK_GATE_EXIT:-0}"
`;

type Sandbox = {
  base: string;
  repo: string;
  remote: string;
  gateDir: string;
  env: NodeJS.ProcessEnv;
};

function cleanEnv(base: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key.startsWith("GIT_") || key === "OMNIROUTE_REQUIRE_PREPUSH_GATE") continue;
    env[key] = value;
  }
  return {
    ...env,
    HOME: base,
    GIT_CONFIG_GLOBAL: join(base, "gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_CEILING_DIRECTORIES: dirname(base),
  };
}

function run(
  cmd: string,
  args: string[],
  opts: { cwd: string; env: NodeJS.ProcessEnv; input?: string }
): SpawnSyncReturns<string> {
  return spawnSync(cmd, args, {
    cwd: opts.cwd,
    env: opts.env,
    input: opts.input ?? "",
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
}

function git(sb: Sandbox, cwd: string, ...args: string[]): string {
  const res = run("git", args, { cwd, env: sb.env });
  assert.equal(res.status, 0, `git ${args.join(" ")} failed:\n${res.stderr}`);
  return res.stdout.trim();
}

function makeSandbox(t: { after: (fn: () => void) => void }, withGate: boolean): Sandbox {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "pre-push-hook-")));
  t.after(() => rmSync(base, { recursive: true, force: true }));

  const sb: Sandbox = {
    base,
    repo: join(base, "repo"),
    remote: join(base, "remote.git"),
    gateDir: join(base, "local-ops", "scripts"),
    env: cleanEnv(base),
  };
  writeFileSync(
    sb.env.GIT_CONFIG_GLOBAL as string,
    [
      "[user]",
      "\tname = External Dev",
      "\temail = dev@example.com",
      "[init]",
      "\tdefaultBranch = main",
      "[commit]",
      "\tgpgsign = false",
      "",
    ].join("\n")
  );

  mkdirSync(sb.repo);
  git(sb, base, "init", "--bare", "-q", sb.remote);
  git(sb, sb.repo, "init", "-q");
  writeFileSync(join(sb.repo, ".git", "info", "exclude"), "worktrees/\n");
  mkdirSync(join(sb.repo, ".husky"));
  copyFileSync(HUSKY_PRE_PUSH, join(sb.repo, ".husky", "pre-push"));
  chmodSync(join(sb.repo, ".husky", "pre-push"), 0o755);
  writeFileSync(join(sb.repo, "README.md"), "hello\n");
  git(sb, sb.repo, "add", "-A");
  git(sb, sb.repo, "commit", "-q", "-m", "init");
  git(sb, sb.repo, "remote", "add", "origin", sb.remote);

  if (withGate) {
    mkdirSync(sb.gateDir, { recursive: true });
    writeFileSync(join(sb.gateDir, "github-pre-push-gate.sh"), MOCK_GATE, { mode: 0o755 });
  }
  return sb;
}

function addWorktree(sb: Sandbox, name: string): string {
  const wt = join(sb.repo, "worktrees", name);
  git(sb, sb.repo, "worktree", "add", "-q", "-b", name, wt);
  writeFileSync(join(wt, `${name}.txt`), `${name}\n`);
  git(sb, wt, "add", "-A");
  git(sb, wt, "commit", "-q", "-m", `add ${name}`);
  return wt;
}

function setup(sb: Sandbox, cwd = sb.repo): SpawnSyncReturns<string> {
  const res = run(process.execPath, [SETUP_SCRIPT], { cwd, env: sb.env });
  assert.equal(res.status, 0, `setup-hooks failed:\n${res.stderr}`);
  return res;
}

function gateLog(sb: Sandbox): string {
  const file = join(sb.gateDir, "gate.log");
  return existsSync(file) ? readFileSync(file, "utf8") : "";
}

function refLines(count: number): string {
  const zero = "0".repeat(40);
  return Array.from(
    { length: count },
    (_, i) => `refs/heads/b${i} ${"a".repeat(40)} refs/heads/b${i} ${zero}\n`
  ).join("");
}

// ── setup-hooks.mjs ─────────────────────────────────────────────────────────

test("setup-hooks exits 0 silently outside a git checkout", (t) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "pre-push-nogit-")));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const res = run(process.execPath, [SETUP_SCRIPT], { cwd: base, env: cleanEnv(base) });
  assert.equal(res.status, 0);
  assert.equal(res.stdout, "");
  assert.equal(res.stderr, "");
});

test("contributor mode points core.hooksPath at the tracked .husky dir", (t) => {
  const sb = makeSandbox(t, false);
  setup(sb);
  assert.equal(git(sb, sb.repo, "config", "--get", "core.hooksPath"), ".husky");
  assert.equal(existsSync(join(sb.repo, ".git", "hooks", "pre-push")), false);
});

test("maintainer mode installs shared dispatchers and an absolute core.hooksPath", (t) => {
  const sb = makeSandbox(t, true);
  const wt = addWorktree(sb, "feature");
  // Running from a linked worktree must still target the common git dir.
  setup(sb, wt);

  const hooksDir = join(sb.repo, ".git", "hooks");
  assert.equal(git(sb, wt, "config", "--get", "core.hooksPath"), hooksDir);
  assert.equal(git(sb, sb.repo, "config", "--get", "core.hooksPath"), hooksDir);
  for (const name of ["pre-push", "pre-commit"]) {
    const file = join(hooksDir, name);
    assert.equal(statSync(file).mode & 0o777, 0o755, `${name} must be 0755`);
    const body = readFileSync(file, "utf8");
    assert.match(body, /^#!\/usr\/bin\/env sh\n/);
    assert.equal(body.includes(sb.base), false, `${name} must not embed absolute paths`);
  }
  assert.match(
    readFileSync(join(hooksDir, "pre-push"), "utf8"),
    /local-ops\/scripts\/github-pre-push-gate\.sh/
  );
});

test("maintainer mode is idempotent and repairs a husky-style hooksPath", (t) => {
  const sb = makeSandbox(t, true);
  git(sb, sb.repo, "config", "core.hooksPath", ".husky/_");
  setup(sb);
  setup(sb);
  assert.equal(
    git(sb, sb.repo, "config", "--get", "core.hooksPath"),
    join(sb.repo, ".git", "hooks")
  );
});

// ── worktree propagation ────────────────────────────────────────────────────

test("git push from a linked worktree runs the shared pre-push gate", (t) => {
  const sb = makeSandbox(t, true);
  const wt = addWorktree(sb, "feature");
  setup(sb);

  const ok = run("git", ["push", "--dry-run", "origin", "feature"], { cwd: wt, env: sb.env });
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(gateLog(sb), new RegExp(`args=origin ${sb.remote}\\nlines=1\\n`));

  const blocked = run("git", ["push", "--dry-run", "origin", "feature"], {
    cwd: wt,
    env: { ...sb.env, MOCK_GATE_EXIT: "1" },
  });
  assert.notEqual(blocked.status, 0, "gate exit 1 must reject the push");
  assert.match(blocked.stderr, /failed to push|pre-push hook/i);
});

test("worktrees created after setup inherit the gate", (t) => {
  const sb = makeSandbox(t, true);
  setup(sb);
  const wt = addWorktree(sb, "late");
  const res = run("git", ["push", "--dry-run", "origin", "late"], {
    cwd: wt,
    env: { ...sb.env, MOCK_GATE_EXIT: "1" },
  });
  assert.notEqual(res.status, 0);
  assert.match(gateLog(sb), /lines=1/);
});

test("shared pre-push dispatcher fails closed when the gate disappears", (t) => {
  const sb = makeSandbox(t, true);
  const wt = addWorktree(sb, "feature");
  setup(sb);
  rmSync(join(sb.gateDir, "github-pre-push-gate.sh"));

  const res = run("git", ["push", "--dry-run", "origin", "feature"], { cwd: wt, env: sb.env });
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /pre-push gate script is missing/);
});

test("shared pre-push dispatcher fails closed when the gate is not executable", (t) => {
  const sb = makeSandbox(t, true);
  setup(sb);
  chmodSync(join(sb.gateDir, "github-pre-push-gate.sh"), 0o644);

  const res = run("sh", [join(sb.repo, ".git", "hooks", "pre-push"), "origin", sb.remote], {
    cwd: sb.repo,
    env: sb.env,
    input: refLines(3),
  });
  assert.equal(res.error, undefined);
  assert.equal(res.status, 1);
});

test("shared pre-commit dispatcher delegates to the worktree's .husky/pre-commit", (t) => {
  const sb = makeSandbox(t, true);
  const wt = addWorktree(sb, "feature");
  setup(sb);

  const marker = join(sb.base, "pre-commit.ran");
  const hook = join(wt, ".husky", "pre-commit");
  writeFileSync(hook, `#!/usr/bin/env sh\ngit rev-parse --show-toplevel > "${marker}"\n`, {
    mode: 0o755,
  });
  writeFileSync(join(wt, "more.txt"), "more\n");
  git(sb, wt, "add", "more.txt");
  git(sb, wt, "commit", "-q", "-m", "more");
  assert.equal(readFileSync(marker, "utf8").trim(), wt);

  // Without a tracked pre-commit the dispatcher is a no-op.
  rmSync(hook);
  writeFileSync(join(wt, "again.txt"), "again\n");
  git(sb, wt, "add", "again.txt");
  git(sb, wt, "commit", "-q", "-m", "again");
});

// ── .husky/pre-push ─────────────────────────────────────────────────────────

function huskyPush(sb: Sandbox, cwd: string, env: NodeJS.ProcessEnv = sb.env, lines = 1) {
  return run("sh", [join(sb.repo, ".husky", "pre-push"), "origin", sb.remote], {
    cwd,
    env,
    input: refLines(lines),
  });
}

test(".husky/pre-push passes external contributors through when the gate is absent", (t) => {
  const sb = makeSandbox(t, false);
  const wt = addWorktree(sb, "feature");
  const res = huskyPush(sb, wt);
  assert.equal(res.error, undefined);
  assert.equal(res.status, 0, res.stderr);
});

test(".husky/pre-push fails closed for the maintainer identity without the gate", (t) => {
  const sb = makeSandbox(t, false);
  const wt = addWorktree(sb, "feature");

  git(sb, sb.repo, "config", "user.name", "b3nw");
  const byName = huskyPush(sb, wt);
  assert.equal(byName.status, 1);
  assert.match(byName.stderr, /local pre-push gate script is missing/);

  git(sb, sb.repo, "config", "user.name", "Someone");
  git(sb, sb.repo, "config", "user.email", "189466+b3nw@users.noreply.github.com");
  assert.equal(huskyPush(sb, wt).status, 1);

  git(sb, sb.repo, "config", "user.email", "dev@example.com");
  assert.equal(huskyPush(sb, wt).status, 0);
  assert.equal(huskyPush(sb, wt, { ...sb.env, OMNIROUTE_REQUIRE_PREPUSH_GATE: "1" }).status, 1);
});

test(".husky/pre-push hands argv and stdin to the gate from a worktree", (t) => {
  const sb = makeSandbox(t, true);
  const wt = addWorktree(sb, "feature");

  const res = huskyPush(sb, wt, sb.env, 4);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(gateLog(sb), `args=origin ${sb.remote}\nlines=4\n`);

  const blocked = huskyPush(sb, wt, { ...sb.env, MOCK_GATE_EXIT: "1" });
  assert.equal(blocked.status, 1);
});

test("contributor-mode git push runs .husky/pre-push from a linked worktree", (t) => {
  const sb = makeSandbox(t, false);
  const wt = addWorktree(sb, "feature");
  setup(sb);

  const ok = run("git", ["push", "--dry-run", "origin", "feature"], { cwd: wt, env: sb.env });
  assert.equal(ok.status, 0, ok.stderr);

  git(sb, sb.repo, "config", "user.name", "b3nw");
  const blocked = run("git", ["push", "--dry-run", "origin", "feature"], { cwd: wt, env: sb.env });
  assert.notEqual(blocked.status, 0);
  assert.match(blocked.stderr, /local pre-push gate script is missing/);
});

test("large multi-line stdin payloads are drained without EPIPE", (t) => {
  // ~1.9 MB of ref lines: far past the pipe buffer, so a hook that exits
  // without draining stdin surfaces as an EPIPE error on the writer.
  const sb = makeSandbox(t, false);
  setup(sb);

  const pass = huskyPush(sb, sb.repo, sb.env, 20_000);
  assert.equal(pass.error, undefined);
  assert.equal(pass.status, 0);

  const failClosed = huskyPush(
    sb,
    sb.repo,
    { ...sb.env, OMNIROUTE_REQUIRE_PREPUSH_GATE: "1" },
    20_000
  );
  assert.equal(failClosed.error, undefined);
  assert.equal(failClosed.status, 1);

  const gated = makeSandbox(t, true);
  setup(gated);
  chmodSync(join(gated.gateDir, "github-pre-push-gate.sh"), 0o644);
  const dispatcher = run(
    "sh",
    [join(gated.repo, ".git", "hooks", "pre-push"), "origin", gated.remote],
    { cwd: gated.repo, env: gated.env, input: refLines(20_000) }
  );
  assert.equal(dispatcher.error, undefined);
  assert.equal(dispatcher.status, 1);
});
