#!/usr/bin/env node
/**
 * Git hook installer (wired to `npm run prepare`).
 *
 * Replaces bare `husky`, which pins `core.hooksPath` to `.husky/_`. That
 * directory is gitignored and only generated in the primary checkout, so every
 * linked worktree silently ran zero hooks.
 *
 * Two modes, picked by whether a maintainer-only pre-push gate sits next to the
 * repository (`<repo-root>/../local-ops/scripts/github-pre-push-gate.sh`):
 *
 *   maintainer — writes `pre-push` / `pre-commit` dispatchers into the shared
 *                `<git-common-dir>/hooks` and points `core.hooksPath` at that
 *                absolute path, so every worktree enforces the same hooks.
 *   contributor — points `core.hooksPath` at the tracked `.husky` directory.
 *
 * Exits 0 without output outside a git checkout (tarball, Docker build).
 */

import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const GATE_RELATIVE_PATH = path.join("local-ops", "scripts", "github-pre-push-gate.sh");
export const HOOK_MARKER = "# managed by scripts/git/setup-hooks.mjs";

// Both dispatchers resolve paths at run time so they keep working when the
// repository is moved and never embed a host-specific absolute path.
export const PRE_PUSH_DISPATCHER = `#!/usr/bin/env sh
${HOOK_MARKER} — do not edit, rerun it instead.
# Delegates to the maintainer pre-push gate; fails closed when it is missing.
COMMON_DIR="$(git rev-parse --path-format=absolute --git-common-dir 2>/dev/null || true)"
if [ -n "$COMMON_DIR" ]; then
  REPO_ROOT="$(dirname "$COMMON_DIR")"
  GATE="$(dirname "$REPO_ROOT")/local-ops/scripts/github-pre-push-gate.sh"
else
  GATE=""
fi
if [ -z "$GATE" ] || [ ! -f "$GATE" ] || [ ! -x "$GATE" ]; then
  cat >/dev/null 2>&1 || true
  echo "pre-push: local pre-push gate script is missing or not executable: \${GATE:-<unresolved>}" >&2
  echo "pre-push: refusing to push (fail closed)." >&2
  exit 1
fi
exec "$GATE" "$@"
`;

export const PRE_COMMIT_DISPATCHER = `#!/usr/bin/env sh
${HOOK_MARKER} — do not edit, rerun it instead.
# Runs the tracked .husky/pre-commit of whichever worktree is committing.
TOP="$(git rev-parse --show-toplevel 2>/dev/null || true)"
HOOK="$TOP/.husky/pre-commit"
if [ -n "$TOP" ] && [ -f "$HOOK" ] && [ -x "$HOOK" ]; then
  exec "$HOOK" "$@"
fi
exit 0
`;

function git(args, cwd) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();
}

/**
 * Configure hooks for the repository containing `cwd`.
 * Returns the mode applied, or `null` when `cwd` is not inside a git checkout.
 */
export function setupHooks({ cwd = process.cwd() } = {}) {
  let commonDir;
  try {
    commonDir = git(["rev-parse", "--path-format=absolute", "--git-common-dir"], cwd);
  } catch {
    return null;
  }
  if (!commonDir) return null;

  const repoRoot = path.dirname(commonDir);
  const privateGate = path.resolve(repoRoot, "..", GATE_RELATIVE_PATH);

  if (!existsSync(privateGate)) {
    git(["config", "core.hooksPath", ".husky"], cwd);
    return { mode: "contributor", hooksPath: ".husky" };
  }

  const hooksDir = path.join(commonDir, "hooks");
  mkdirSync(hooksDir, { recursive: true });
  for (const [name, body] of [
    ["pre-push", PRE_PUSH_DISPATCHER],
    ["pre-commit", PRE_COMMIT_DISPATCHER],
  ]) {
    const file = path.join(hooksDir, name);
    writeFileSync(file, body, { mode: 0o755 });
    // writeFileSync only applies `mode` on creation; force it for rewrites.
    chmodSync(file, 0o755);
  }
  git(["config", "core.hooksPath", hooksDir], cwd);
  return { mode: "maintainer", hooksPath: hooksDir };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const result = setupHooks();
    if (result) console.log(`[setup-hooks] ${result.mode}: core.hooksPath=${result.hooksPath}`);
  } catch (err) {
    console.warn(`[setup-hooks] hook setup skipped: ${err?.message ?? err}`);
  }
}
