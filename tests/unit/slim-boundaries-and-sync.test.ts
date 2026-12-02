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
  classifyFileChange,
  DEFAULT_ANCESTOR_REFS,
  DEFAULT_TARGET_REF,
  globToRegExp,
  isPathAllowedInSlim,
  isSlimProtectedPath,
  loadSlimExclusions,
  matchesPathPrefixes,
  parseCliArgs,
  parseLsTreeOutput,
  runSync,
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
