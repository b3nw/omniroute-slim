import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  checkAllowedLocales,
  checkForbiddenImports,
  checkPackageDependencies,
  checkTrackedFiles,
  extractImportSpecifiers,
  runBoundaryChecks,
} from "../../scripts/check/check-slim-boundaries.mjs";
import {
  assertSafeTargetPath,
  classifyFileChange,
  DEFAULT_ANCESTOR_REFS,
  DEFAULT_TARGET_REF,
  globToRegExp,
  isPathAllowedInSlim,
  isSlimProtectedPath,
  loadSlimExclusions,
  matchesPathPrefixes,
  parseCliArgs,
  parseGitStatusPorcelainZ,
  parseLsTreeOutput,
  runSync,
  validateGitSymlinkTarget,
} from "../../scripts/upstream/sync-filtered-upstream.mjs";
import { ciTokens } from "@omniroute/ui-kit/tokens";

const ROOT = process.cwd();
const exclusions = loadSlimExclusions(ROOT);

describe("check-slim-boundaries", () => {
  it("passes cleanly on the current repository HEAD", () => {
    const res = runBoundaryChecks(ROOT, exclusions);
    assert.equal(res.ok, true, JSON.stringify(res, null, 2));
    assert.deepEqual(res.trackedViolations, []);
    assert.deepEqual(res.staleExceptions, []);
    assert.deepEqual(res.depViolations, []);
    assert.deepEqual(res.localeDisallowed, []);
    assert.deepEqual(res.localeMissing, []);
    assert.deepEqual(res.importViolations, []);
  });

  it("detects synthetic tracked path, dependency, locale, and import violations", () => {
    const tracked = checkTrackedFiles(
      [
        "src/mitm/proxy.ts",
        "docs/i18n/ar/README.md",
        "src/i18n/messages/ar.json",
        "src/i18n/messages/en.json",
        "bin/cli/locales/en.json",
      ],
      {
        excludedPathGlobs: exclusions.excludedPathGlobs,
        allowlistedTrackedExceptions: ["bin/cli/locales/en.json", "stale/missing-file.ts"],
      }
    );
    assert.deepEqual(tracked.violations, [
      "src/mitm/proxy.ts",
      "docs/i18n/ar/README.md",
      "src/i18n/messages/ar.json",
    ]);
    assert.deepEqual(tracked.staleExceptions, ["stale/missing-file.ts"]);

    const deps = checkPackageDependencies(
      [
        {
          path: "package.json",
          data: {
            dependencies: { next: "16.3.2", "sqlite-vec": "0.1.0" },
            optionalDependencies: { "playwright-core": "1.50.0" },
          },
        },
      ],
      exclusions
    );
    assert.equal(deps.length, 2);
    assert.deepEqual(
      deps.map((d) => d.dependency),
      ["sqlite-vec", "playwright-core"]
    );

    const locales = checkAllowedLocales(
      ["src/i18n/messages/en.json", "src/i18n/messages/ko.json"],
      exclusions
    );
    assert.deepEqual(locales.disallowed, ["src/i18n/messages/ko.json"]);
    assert.equal(locales.missing.includes("de"), true);

    const sampleCode = `
      // import foo from "@/lib/a2a/client";
      /* const x = require("sqlite-vec"); */
      import { bar } from "@/lib/memory/store";
      const mod = require("onnxruntime-node");
      const dyn = await import("@/mitm/cert");
      import { ok } from "@/lib/db/providers";
    `;
    const specs = extractImportSpecifiers(sampleCode);
    assert.deepEqual(specs, [
      "@/lib/memory/store",
      "@/lib/db/providers",
      "onnxruntime-node",
      "@/mitm/cert",
    ]);

    const imports = checkForbiddenImports(
      [
        { path: "src/app/api/test/route.ts", content: sampleCode },
        { path: "tests/unit/example.test.ts", content: `import "@/lib/memory/store";` },
      ],
      exclusions
    );
    assert.equal(imports.length, 3);
    assert.deepEqual(
      imports.map((v) => v.specifier),
      ["@/lib/memory/store", "onnxruntime-node", "@/mitm/cert"]
    );
  });
});

describe("sync-filtered-upstream", () => {
  it("evaluates globs, locale rules, protected paths, and path prefixes accurately", () => {
    assert.equal(
      globToRegExp("src/i18n/messages/!(en|pt-BR).json").test("src/i18n/messages/en.json"),
      false
    );
    assert.equal(
      globToRegExp("src/i18n/messages/!(en|pt-BR).json").test("src/i18n/messages/pt-BR.json"),
      false
    );
    assert.equal(
      globToRegExp("src/i18n/messages/!(en|pt-BR).json").test("src/i18n/messages/pt.json"),
      true
    );
    assert.equal(
      globToRegExp("src/i18n/messages/!(en|pt-BR).json").test("src/i18n/messages/en-US.json"),
      true
    );

    assert.equal(isPathAllowedInSlim("src/i18n/messages/ja.json", exclusions), true);
    assert.equal(isPathAllowedInSlim("src/i18n/messages/ar.json", exclusions), false);
    assert.equal(isPathAllowedInSlim("src/mitm/server.ts", exclusions), false);
    assert.equal(isPathAllowedInSlim("open-sse/services/usage.ts", exclusions), true);

    assert.equal(isSlimProtectedPath("UPSTREAM_BASE.json", exclusions), true);
    assert.equal(isSlimProtectedPath("src/extensions/gg/index.ts", exclusions), true);
    assert.equal(isSlimProtectedPath("src/lib/db/slim-migrations/001.sql", exclusions), true);
    assert.equal(isSlimProtectedPath("src/lib/db/providers.ts", exclusions), false);

    assert.equal(
      matchesPathPrefixes("open-sse/executors/codex/index.ts", ["open-sse/executors/codex"]),
      true
    );
    assert.equal(
      matchesPathPrefixes("open-sse/executors/codexExtra/index.ts", ["open-sse/executors/codex"]),
      false
    );
  });

  it("parses git ls-tree output and classifies per-file states", () => {
    const tree = parseLsTreeOutput(
      "100644 blob aaaa\tsrc/a.ts\x00100755 blob bbbb\tscripts/run.sh\x00"
    );
    assert.equal(tree.size, 2);
    assert.deepEqual(tree.get("src/a.ts"), { mode: "100644", type: "blob", sha: "aaaa" });
    assert.deepEqual(tree.get("scripts/run.sh"), { mode: "100755", type: "blob", sha: "bbbb" });

    assert.equal(
      classifyFileChange({
        filePath: "src/lib/usage/calc.ts",
        headEntry: { mode: "100644", type: "blob", sha: "anc1" },
        targetEntry: { mode: "100644", type: "blob", sha: "tgt1" },
        ancestorEntries: [{ ref: "v3.8.54", entry: { mode: "100644", type: "blob", sha: "anc1" } }],
        exclusions,
      }).category,
      "fast-forward"
    );

    assert.equal(
      classifyFileChange({
        filePath: "src/lib/usage/new.ts",
        headEntry: null,
        targetEntry: { mode: "100644", type: "blob", sha: "tgt1" },
        ancestorEntries: [],
        exclusions,
      }).category,
      "upstream-new"
    );

    assert.equal(
      classifyFileChange({
        filePath: "src/lib/usage/excised.ts",
        headEntry: null,
        targetEntry: { mode: "100644", type: "blob", sha: "tgt1" },
        ancestorEntries: [{ ref: "v3.8.50", entry: { mode: "100644", type: "blob", sha: "anc1" } }],
        exclusions,
      }).category,
      "deleted-in-slim"
    );

    assert.equal(
      classifyFileChange({
        filePath: "src/lib/usage/custom.ts",
        headEntry: { mode: "100644", type: "blob", sha: "slim1" },
        targetEntry: { mode: "100644", type: "blob", sha: "anc1" },
        ancestorEntries: [{ ref: "v3.8.54", entry: { mode: "100644", type: "blob", sha: "anc1" } }],
        exclusions,
      }).category,
      "slim-ahead"
    );

    assert.equal(
      classifyFileChange({
        filePath: "UPSTREAM_BASE.json",
        headEntry: { mode: "100644", type: "blob", sha: "a" },
        targetEntry: { mode: "100644", type: "blob", sha: "b" },
        ancestorEntries: [],
        exclusions,
      }).category,
      "protected"
    );
  });

  it("dry-run classifies cheap-inference/release/v3.8.55 cleanly without excluding core or leaking excised paths", () => {
    const report = runSync(
      parseCliArgs([
        "--dry-run",
        "--target",
        DEFAULT_TARGET_REF,
        "--ancestor-refs",
        DEFAULT_ANCESTOR_REFS.join(","),
      ]),
      ROOT
    );
    assert.equal(report.dryRun, true);
    assert.ok(report.counts.excluded > 0);
    assert.ok(report.counts.protected > 0);
    assert.ok(report.counts.fastForward > 0);

    for (const group of [
      report.actionable.fastForward,
      report.actionable.upstreamNew,
      report.actionable.diverged,
    ]) {
      for (const entry of group) {
        assert.equal(
          isPathAllowedInSlim(entry.path, exclusions),
          true,
          `Leaked excluded path: ${entry.path}`
        );
        assert.equal(
          isSlimProtectedPath(entry.path, exclusions),
          false,
          `Leaked protected path: ${entry.path}`
        );
      }
    }
  });

  it("supports --update-vendor-branch, --apply-fast-forward, and --apply-clean-3way in an isolated git repo", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "slim-sync-e2e-"));
    try {
      const git = (...args) =>
        execFileSync("git", ["-C", tmp, ...args], {
          encoding: "utf8",
          env: {
            ...process.env,
            GIT_AUTHOR_NAME: "b3nw",
            GIT_AUTHOR_EMAIL: "189466+b3nw@users.noreply.github.com",
            GIT_COMMITTER_NAME: "b3nw",
            GIT_COMMITTER_EMAIL: "189466+b3nw@users.noreply.github.com",
          },
        }).trim();

      const write = (rel, content) => {
        const p = path.join(tmp, rel);
        fs.mkdirSync(path.dirname(p), { recursive: true });
        fs.writeFileSync(p, content, "utf8");
      };

      git("init", "-b", "main");
      write(
        "ops/slim-exclusions.json",
        fs.readFileSync(path.join(ROOT, "ops/slim-exclusions.json"), "utf8")
      );
      write("README.md", "slim readme\n");
      write("src/ff.ts", "export const v = 1;\n");
      write("src/merge.ts", "line1\nline2\nline3\nline4\nline5\n");
      write("src/conflict.ts", "shared1\nshared2\n");
      git("add", "-A");
      git("commit", "-m", "base ancestor");
      git("branch", "anc-50");

      // Upstream v3.8.55 branch from anc-50
      git("checkout", "-b", "up-55", "anc-50");
      write("README.md", "upstream readme\n");
      write("src/ff.ts", "export const v = 2;\n");
      write("src/newfile.ts", "export const added = true;\n");
      write("src/mitm/bad.ts", "should be excluded\n");
      write("src/merge.ts", "line1\nline2\nline3\nline4\nline5-up\n");
      write("src/conflict.ts", "shared1\nupstream-edit\n");
      git("add", "-A");
      git("commit", "-m", "upstream 55");

      // Slim HEAD modifies merge.ts top and conflict.ts
      git("checkout", "main");
      write("src/merge.ts", "line1-slim\nline2\nline3\nline4\nline5\n");
      write("src/conflict.ts", "shared1\nslim-edit\n");
      git("add", "-A");
      git("commit", "-m", "slim head");

      const vendorRes = runSync(
        parseCliArgs([
          "--target",
          "up-55",
          "--ancestor-refs",
          "anc-50",
          "--vendor-branch",
          "vendor/upstream-slim",
          "--update-vendor-branch",
        ]),
        tmp
      );
      assert.ok(vendorRes.vendorBranch?.targetCommit);
      const vendorFiles = git("ls-tree", "-r", "--name-only", "vendor/upstream-slim").split(
        /\r?\n/
      );
      assert.equal(vendorFiles.includes("src/mitm/bad.ts"), false);
      assert.equal(vendorFiles.includes("src/newfile.ts"), true);

      const applyRes = runSync(
        parseCliArgs([
          "--target",
          "up-55",
          "--ancestor-refs",
          "anc-50",
          "--paths",
          "src,README.md",
          "--apply-fast-forward",
          "--apply-clean-3way",
        ]),
        tmp
      );

      assert.equal(fs.readFileSync(path.join(tmp, "README.md"), "utf8"), "slim readme\n");
      assert.equal(fs.existsSync(path.join(tmp, "src/mitm/bad.ts")), false);
      assert.equal(fs.readFileSync(path.join(tmp, "src/ff.ts"), "utf8"), "export const v = 2;\n");
      assert.equal(
        fs.readFileSync(path.join(tmp, "src/newfile.ts"), "utf8"),
        "export const added = true;\n"
      );
      assert.equal(
        fs.readFileSync(path.join(tmp, "src/merge.ts"), "utf8"),
        "line1-slim\nline2\nline3\nline4\nline5-up\n"
      );
      assert.equal(
        fs.readFileSync(path.join(tmp, "src/conflict.ts"), "utf8"),
        "shared1\nslim-edit\n"
      );
      assert.equal(applyRes.applied.clean3WayConflicted.length, 1);
      assert.equal(applyRes.applied.clean3WayConflicted[0].path, "src/conflict.ts");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("aborts apply without mutating any file when target paths have unstaged, staged, or untracked local edits", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "slim-sync-dirty-"));
    try {
      const git = (...args) =>
        execFileSync("git", ["-C", tmp, ...args], {
          encoding: "utf8",
          env: {
            ...process.env,
            GIT_AUTHOR_NAME: "b3nw",
            GIT_AUTHOR_EMAIL: "189466+b3nw@users.noreply.github.com",
            GIT_COMMITTER_NAME: "b3nw",
            GIT_COMMITTER_EMAIL: "189466+b3nw@users.noreply.github.com",
          },
        }).trim();

      const write = (rel, content) => {
        const p = path.join(tmp, rel);
        fs.mkdirSync(path.dirname(p), { recursive: true });
        fs.writeFileSync(p, content, "utf8");
      };

      git("init", "-b", "main");
      write(
        "ops/slim-exclusions.json",
        fs.readFileSync(path.join(ROOT, "ops/slim-exclusions.json"), "utf8")
      );
      write("src/clean-ff.ts", "export const clean = 1;\n");
      write("src/dirty-ff.ts", "export const dirty = 1;\n");
      write("src/staged-merge.ts", "a\nb\nc\nd\n");
      git("add", "-A");
      git("commit", "-m", "base");
      git("branch", "anc-50");

      git("checkout", "-b", "up-55", "anc-50");
      write("src/clean-ff.ts", "export const clean = 2;\n");
      write("src/dirty-ff.ts", "export const dirty = 2;\n");
      write("src/new-collision.ts", "export const fromUpstream = true;\n");
      write("src/staged-merge.ts", "a\nb\nc\nd-upstream\n");
      git("add", "-A");
      git("commit", "-m", "upstream 55");

      git("checkout", "main");
      write("src/staged-merge.ts", "a-slim\nb\nc\nd\n");
      git("add", "src/staged-merge.ts");
      git("commit", "-m", "slim head");

      // 1. Unstaged edit on dirty-ff.ts must abort before clean-ff.ts is touched
      write("src/dirty-ff.ts", "export const dirty = 'local-unstaged';\n");
      assert.throws(
        () =>
          runSync(
            parseCliArgs([
              "--target",
              "up-55",
              "--ancestor-refs",
              "anc-50",
              "--paths",
              "src",
              "--apply-fast-forward",
            ]),
            tmp
          ),
        /Aborting apply: destination path\(s\) have uncommitted, staged, or untracked local changes/
      );
      assert.equal(
        fs.readFileSync(path.join(tmp, "src/clean-ff.ts"), "utf8"),
        "export const clean = 1;\n"
      );
      assert.equal(
        fs.readFileSync(path.join(tmp, "src/dirty-ff.ts"), "utf8"),
        "export const dirty = 'local-unstaged';\n"
      );
      git("checkout", "--", "src/dirty-ff.ts");

      // 2. Staged edit on staged-merge.ts must abort clean-3way (and fast-forward) atomically
      write("src/staged-merge.ts", "a-slim\nb-local-staged\nc\nd\n");
      git("add", "src/staged-merge.ts");
      assert.throws(
        () =>
          runSync(
            parseCliArgs([
              "--target",
              "up-55",
              "--ancestor-refs",
              "anc-50",
              "--paths",
              "src",
              "--apply-fast-forward",
              "--apply-clean-3way",
            ]),
            tmp
          ),
        /src\/staged-merge\.ts/
      );
      assert.equal(
        fs.readFileSync(path.join(tmp, "src/clean-ff.ts"), "utf8"),
        "export const clean = 1;\n"
      );
      git("reset", "HEAD", "--", "src/staged-merge.ts");
      git("checkout", "--", "src/staged-merge.ts");

      // 3. Untracked file collision on upstream-new target must abort atomically
      write("src/new-collision.ts", "export const localUntracked = true;\n");
      assert.throws(
        () =>
          runSync(
            parseCliArgs([
              "--target",
              "up-55",
              "--ancestor-refs",
              "anc-50",
              "--paths",
              "src",
              "--apply-fast-forward",
            ]),
            tmp
          ),
        /src\/new-collision\.ts/
      );
      assert.equal(
        fs.readFileSync(path.join(tmp, "src/new-collision.ts"), "utf8"),
        "export const localUntracked = true;\n"
      );
      assert.equal(
        fs.readFileSync(path.join(tmp, "src/clean-ff.ts"), "utf8"),
        "export const clean = 1;\n"
      );

      // Verify porcelain -z parser handles rename records cleanly
      const parsed = parseGitStatusPorcelainZ("R  src/new.ts\0src/old.ts\0 M src/dirty.ts\0");
      assert.deepEqual(parsed, [
        { path: "src/new.ts", status: "R " },
        { path: "src/old.ts", status: "R " },
        { path: "src/dirty.ts", status: " M" },
      ]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("rejects symlink destination paths, symlinked parent directories, and escaping 120000 symlink blobs", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "slim-sync-symlink-"));
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "slim-outside-"));
    try {
      const outsideTarget = path.join(outsideDir, "secret.txt");
      fs.writeFileSync(outsideTarget, "DO_NOT_OVERWRITE", "utf8");

      const git = (...args) =>
        execFileSync("git", ["-C", tmp, ...args], {
          encoding: "utf8",
          env: {
            ...process.env,
            GIT_AUTHOR_NAME: "b3nw",
            GIT_AUTHOR_EMAIL: "189466+b3nw@users.noreply.github.com",
            GIT_COMMITTER_NAME: "b3nw",
            GIT_COMMITTER_EMAIL: "189466+b3nw@users.noreply.github.com",
          },
        }).trim();

      const write = (rel, content) => {
        const p = path.join(tmp, rel);
        fs.mkdirSync(path.dirname(p), { recursive: true });
        fs.writeFileSync(p, content, "utf8");
      };

      assert.throws(() => assertSafeTargetPath(tmp, "../escape.ts"), /unsafe relative path/i);
      assert.throws(() => assertSafeTargetPath(tmp, "/etc/passwd"), /absolute target path/i);
      assert.throws(
        () => validateGitSymlinkTarget(tmp, "src/link", Buffer.from("../../outside\n")),
        /pointing outside repository/i
      );
      assert.throws(
        () => validateGitSymlinkTarget(tmp, "src/link", Buffer.from("/etc/passwd\n")),
        /absolute symlink target/i
      );
      assert.equal(
        validateGitSymlinkTarget(tmp, "src/sub/link", Buffer.from("../target.ts\n")),
        "../target.ts"
      );

      git("init", "-b", "main");
      write(
        "ops/slim-exclusions.json",
        fs.readFileSync(path.join(ROOT, "ops/slim-exclusions.json"), "utf8")
      );
      fs.mkdirSync(path.join(tmp, "src/nested"), { recursive: true });
      fs.symlinkSync(outsideTarget, path.join(tmp, "src/nested/file.ts"));
      git("add", "-A");
      git("commit", "-m", "base with leaf symlink");
      git("branch", "anc-50");

      git("checkout", "-b", "up-55", "anc-50");
      fs.unlinkSync(path.join(tmp, "src/nested/file.ts"));
      write("src/nested/file.ts", "upstream-updated\n");
      write("src/parent-escape/child.ts", "should-not-escape\n");
      git("add", "-A");
      git("commit", "-m", "upstream 55");

      git("checkout", "main");
      // Also create a symlinked parent directory committed on main
      fs.symlinkSync(outsideDir, path.join(tmp, "src/parent-escape"));
      git("add", "-A");
      git("commit", "-m", "add parent symlink");

      assert.throws(
        () =>
          runSync(
            parseCliArgs([
              "--target",
              "up-55",
              "--ancestor-refs",
              "anc-50",
              "--paths",
              "src/nested",
              "--apply-fast-forward",
            ]),
            tmp
          ),
        /Refusing to write through symlink at "src\/nested\/file\.ts"/
      );
      assert.equal(fs.readFileSync(outsideTarget, "utf8"), "DO_NOT_OVERWRITE");

      assert.throws(
        () =>
          runSync(
            parseCliArgs([
              "--target",
              "up-55",
              "--ancestor-refs",
              "anc-50",
              "--paths",
              "src/parent-escape",
              "--apply-fast-forward",
            ]),
            tmp
          ),
        /Refusing to write through symlink at "src\/parent-escape\/child\.ts"/
      );
      assert.equal(fs.existsSync(path.join(outsideDir, "child.ts")), false);

      // Test escaping 120000 symlink blob in upstream target
      git("checkout", "up-55");
      fs.symlinkSync("../../outside-secret", path.join(tmp, "src/bad-link"));
      git("add", "src/bad-link");
      git("commit", "-m", "add escaping 120000 symlink");

      git("checkout", "main");
      assert.throws(
        () =>
          runSync(
            parseCliArgs([
              "--target",
              "up-55",
              "--ancestor-refs",
              "anc-50",
              "--paths",
              "src/bad-link",
              "--apply-fast-forward",
            ]),
            tmp
          ),
        /pointing outside repository/i
      );

      // Test lexically-relative 120000 symlink traversing an on-disk symlink (src/alias -> outsideDir)
      fs.symlinkSync(outsideDir, path.join(tmp, "src/alias"));
      git("add", "src/alias");
      git("commit", "-m", "add on-disk alias symlink");

      git("checkout", "up-55");
      fs.symlinkSync("alias/secret", path.join(tmp, "src/new-link"));
      fs.symlinkSync("alias/sub/file", path.join(tmp, "src/new-link-deep"));
      git("add", "src/new-link", "src/new-link-deep");
      git("commit", "-m", "add alias-traversing 120000 symlinks");

      git("checkout", "main");
      assert.throws(
        () =>
          runSync(
            parseCliArgs([
              "--target",
              "up-55",
              "--ancestor-refs",
              "anc-50",
              "--paths",
              "src/new-link",
              "--apply-fast-forward",
            ]),
            tmp
          ),
        /traversing absolute or unsafe symlink/i
      );
      assert.throws(
        () =>
          runSync(
            parseCliArgs([
              "--target",
              "up-55",
              "--ancestor-refs",
              "anc-50",
              "--paths",
              "src/new-link-deep",
              "--apply-fast-forward",
            ]),
            tmp
          ),
        /traversing absolute or unsafe symlink/i
      );
      assert.equal(fs.existsSync(path.join(tmp, "src/new-link")), false);
      assert.equal(fs.existsSync(path.join(tmp, "src/new-link-deep")), false);

      // (a) Multi-hop symlink expansion before `..` collapse:
      // src/jump -> ../../outside/deep, src/existing -> jump/../safe, incoming src/link -> existing
      fs.symlinkSync("../../outside/deep", path.join(tmp, "src/jump"));
      fs.symlinkSync("jump/../safe", path.join(tmp, "src/existing"));
      // (b) Untrusted on-disk absolute symlink hop even if inside repo prefix:
      fs.symlinkSync(path.join(tmp, "jump/../safe"), path.join(tmp, "src/existing-abs"));
      git("add", "src/jump", "src/existing", "src/existing-abs");
      git("commit", "-m", "add multi-hop and absolute symlinks");

      git("checkout", "up-55");
      fs.symlinkSync("existing", path.join(tmp, "src/link"));
      fs.symlinkSync("existing-abs", path.join(tmp, "src/link-abs"));
      git("add", "src/link", "src/link-abs");
      git("commit", "-m", "add incoming symlinks to multi-hop and abs symlinks");

      git("checkout", "main");
      assert.throws(
        () =>
          runSync(
            parseCliArgs([
              "--target",
              "up-55",
              "--ancestor-refs",
              "anc-50",
              "--paths",
              "src/link",
              "--apply-fast-forward",
            ]),
            tmp
          ),
        /pointing outside repository/i
      );
      assert.throws(
        () =>
          runSync(
            parseCliArgs([
              "--target",
              "up-55",
              "--ancestor-refs",
              "anc-50",
              "--paths",
              "src/link-abs",
              "--apply-fast-forward",
            ]),
            tmp
          ),
        /traversing absolute or unsafe symlink/i
      );
      assert.equal(fs.existsSync(path.join(tmp, "src/link")), false);
      assert.equal(fs.existsSync(path.join(tmp, "src/link-abs")), false);
      assert.equal(fs.readFileSync(outsideTarget, "utf8"), "DO_NOT_OVERWRITE");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });
});

describe("@omniroute/ui-kit workspace adoption", () => {
  it("resolves @omniroute/ui-kit workspace, tokens, tsconfig paths, and next.config.mjs entries", async () => {
    assert.equal(ciTokens.color.observed.canvas, "#fbfbf8");

    const uiKitPkgPath = path.join(ROOT, "node_modules/@omniroute/ui-kit/package.json");
    const uiKitPkg = JSON.parse(fs.readFileSync(uiKitPkgPath, "utf8"));
    assert.equal(uiKitPkg.name, "@omniroute/ui-kit");

    const resolvedTokens = import.meta.resolve("@omniroute/ui-kit/tokens");
    assert.ok(resolvedTokens.endsWith("packages/ui-kit/src/tokens.ts"));
    const resolvedRoot = import.meta.resolve("@omniroute/ui-kit");
    assert.ok(resolvedRoot.endsWith("packages/ui-kit/src/index.ts"));

    for (const relTarget of Object.values(uiKitPkg.exports)) {
      const resolvedTarget = path.resolve(path.dirname(uiKitPkgPath), String(relTarget));
      assert.equal(
        fs.existsSync(resolvedTarget),
        true,
        `Missing ui-kit export target: ${resolvedTarget}`
      );
    }

    const tsconfig = JSON.parse(fs.readFileSync(path.join(ROOT, "tsconfig.json"), "utf8"));
    assert.deepEqual(tsconfig.compilerOptions.paths["@omniroute/ui-kit"], [
      "./packages/ui-kit/src",
    ]);
    assert.deepEqual(tsconfig.compilerOptions.paths["@omniroute/ui-kit/*"], [
      "./packages/ui-kit/src/*",
    ]);

    const { default: nextConfig } = await import("../../next.config.mjs");
    assert.equal(nextConfig.transpilePackages.includes("@omniroute/ui-kit"), true);
    assert.equal(
      nextConfig.experimental.optimizePackageImports.includes("@omniroute/ui-kit"),
      true
    );
    assert.equal(
      nextConfig.outputFileTracingIncludes["/*"].includes("./src/lib/db/slim-migrations/**/*"),
      true
    );
    assert.equal(
      nextConfig.outputFileTracingIncludes["/*"].includes("./src/i18n/slim-messages/**/*"),
      true
    );
  });
});
