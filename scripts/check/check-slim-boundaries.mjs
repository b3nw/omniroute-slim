#!/usr/bin/env node
// scripts/check/check-slim-boundaries.mjs
// Enforces OmniRoute-Slim boundary invariants from ops/slim-exclusions.json:
//   1. No tracked files match excludedPathGlobs (outside allowlistedTrackedExceptions)
//   2. No package.json declares any forbiddenDependencies
//   3. src/i18n/messages/*.json strictly matches allowedLocales
//   4. No imports in src/ or open-sse/ target forbiddenImportPatterns

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { reportStaleEntries } from "./lib/allowlist.mjs";
import {
  loadSlimExclusions,
  matchesAnyGlob,
  normalizeRepoPath,
} from "../upstream/sync-filtered-upstream.mjs";

const CODE_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"]);

/**
 * Strips `//` and `/* ... * /` comments from JS/TS source while preserving string literals.
 * @param {string} source
 * @returns {string}
 */
export function stripComments(source) {
  let out = "";
  let i = 0;
  const len = source.length;
  while (i < len) {
    const ch = source[i];
    const next = source[i + 1];

    if (ch === "'" || ch === '"' || ch === "`") {
      const quote = ch;
      out += ch;
      i += 1;
      while (i < len) {
        const c = source[i];
        out += c;
        if (c === "\\" && i + 1 < len) {
          out += source[i + 1];
          i += 2;
          continue;
        }
        i += 1;
        if (c === quote) break;
      }
      continue;
    }

    if (ch === "/" && next === "/") {
      while (i < len && source[i] !== "\n") i += 1;
      continue;
    }

    if (ch === "/" && next === "*") {
      i += 2;
      while (i < len && !(source[i] === "*" && source[i + 1] === "/")) {
        if (source[i] === "\n") out += "\n";
        i += 1;
      }
      i += 2;
      continue;
    }

    out += ch;
    i += 1;
  }
  return out;
}

/**
 * Extracts static/dynamic import and require specifiers from JS/TS source (ignoring comments).
 * @param {string} source
 * @returns {string[]}
 */
export function extractImportSpecifiers(source) {
  const clean = stripComments(source);
  const specifiers = [];
  const patterns = [
    /(?:^|[\s;{}()])(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']/gm,
    /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g,
    /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
  ];
  for (const re of patterns) {
    let match;
    while ((match = re.exec(clean)) !== null) {
      specifiers.push(match[1]);
    }
  }
  return specifiers;
}

/**
 * Checks tracked file paths against `excludedPathGlobs` and `allowlistedTrackedExceptions`.
 * @param {string[]} trackedFiles
 * @param {object} exclusions
 * @returns {{ violations: string[], staleExceptions: string[] }}
 */
export function checkTrackedFiles(trackedFiles, exclusions) {
  const normalizedTracked = trackedFiles.map((f) => normalizeRepoPath(f));
  const trackedSet = new Set(normalizedTracked);
  const allowlist = new Set(
    (exclusions.allowlistedTrackedExceptions || []).map((f) => normalizeRepoPath(f))
  );
  const globs = exclusions.excludedPathGlobs || [];

  const violations = [];
  for (const filePath of normalizedTracked) {
    if (allowlist.has(filePath)) continue;
    if (matchesAnyGlob(filePath, globs)) {
      violations.push(filePath);
    }
  }

  const staleExceptions = reportStaleEntries(allowlist, trackedSet, "check-slim-boundaries");
  return { violations, staleExceptions };
}

/**
 * Checks parsed `package.json` manifests against `forbiddenDependencies`.
 * @param {Array<{ path: string, data: object }>} manifests
 * @param {object} exclusions
 * @returns {Array<{ manifest: string, section: string, dependency: string }>}
 */
export function checkPackageDependencies(manifests, exclusions) {
  const forbidden = new Set(exclusions.forbiddenDependencies || []);
  const sections = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"];
  const violations = [];

  for (const { path: manifestPath, data } of manifests) {
    for (const section of sections) {
      const deps = data?.[section];
      if (!deps || typeof deps !== "object") continue;
      for (const depName of Object.keys(deps)) {
        if (forbidden.has(depName)) {
          violations.push({
            manifest: normalizeRepoPath(manifestPath),
            section,
            dependency: depName,
          });
        }
      }
    }
  }
  return violations;
}

/**
 * Checks `src/i18n/messages/*.json` against `allowedLocales`.
 * @param {string[]} messageFiles
 * @param {object} exclusions
 * @returns {{ disallowed: string[], missing: string[] }}
 */
export function checkAllowedLocales(messageFiles, exclusions) {
  const allowed = new Set(exclusions.allowedLocales || []);
  const foundLocales = new Set();
  const disallowed = [];

  for (const rawFile of messageFiles) {
    const filePath = normalizeRepoPath(rawFile);
    const match = /^src\/i18n\/messages\/([^/]+)\.json$/.exec(filePath);
    if (!match) continue;
    const locale = match[1];
    foundLocales.add(locale);
    if (!allowed.has(locale)) {
      disallowed.push(filePath);
    }
  }

  const missing = [...allowed].filter((locale) => !foundLocales.has(locale));
  return { disallowed, missing };
}

/**
 * Checks imports in `src/` and `open-sse/` source files against `forbiddenImportPatterns`.
 * @param {Array<{ path: string, content: string }>} sourceFiles
 * @param {object} exclusions
 * @returns {Array<{ file: string, specifier: string, pattern: string }>}
 */
export function checkForbiddenImports(sourceFiles, exclusions) {
  const patterns = exclusions.forbiddenImportPatterns || [];
  const violations = [];

  for (const { path: rawPath, content } of sourceFiles) {
    const filePath = normalizeRepoPath(rawPath);
    if (!filePath.startsWith("src/") && !filePath.startsWith("open-sse/")) continue;
    if (!CODE_EXTENSIONS.has(path.extname(filePath))) continue;

    const specifiers = extractImportSpecifiers(content);
    for (const specifier of specifiers) {
      for (const pattern of patterns) {
        if (specifier === pattern || specifier.includes(pattern)) {
          violations.push({ file: filePath, specifier, pattern });
        }
      }
    }
  }
  return violations;
}

function getTrackedFiles(root) {
  const raw = execFileSync("git", ["-C", root, "ls-files"], {
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

/**
 * Runs all four boundary checks against a repository root and returns structured results.
 * @param {string} [root]
 * @param {object} [exclusionsOverride]
 */
export function runBoundaryChecks(root = process.cwd(), exclusionsOverride = null) {
  const exclusions = exclusionsOverride || loadSlimExclusions(root);
  const trackedFiles = getTrackedFiles(root);

  const trackedResult = checkTrackedFiles(trackedFiles, exclusions);

  const manifests = [];
  for (const rel of trackedFiles) {
    if (path.basename(rel) === "package.json") {
      const full = path.join(root, rel);
      if (fs.existsSync(full)) {
        manifests.push({
          path: rel,
          data: JSON.parse(fs.readFileSync(full, "utf8")),
        });
      }
    }
  }
  const depViolations = checkPackageDependencies(manifests, exclusions);

  const messageDir = path.join(root, "src/i18n/messages");
  const messageFiles = fs.existsSync(messageDir)
    ? fs
        .readdirSync(messageDir)
        .filter((f) => f.endsWith(".json"))
        .map((f) => `src/i18n/messages/${f}`)
    : [];
  const localeResult = checkAllowedLocales(messageFiles, exclusions);

  const sourceFiles = [];
  for (const rel of trackedFiles) {
    if (!rel.startsWith("src/") && !rel.startsWith("open-sse/")) continue;
    if (!CODE_EXTENSIONS.has(path.extname(rel))) continue;
    const full = path.join(root, rel);
    if (!fs.existsSync(full)) continue;
    sourceFiles.push({
      path: rel,
      content: fs.readFileSync(full, "utf8"),
    });
  }
  const importViolations = checkForbiddenImports(sourceFiles, exclusions);

  const ok =
    trackedResult.violations.length === 0 &&
    trackedResult.staleExceptions.length === 0 &&
    depViolations.length === 0 &&
    localeResult.disallowed.length === 0 &&
    localeResult.missing.length === 0 &&
    importViolations.length === 0;

  return {
    ok,
    trackedFilesCount: trackedFiles.length,
    manifestsCount: manifests.length,
    sourceFilesCount: sourceFiles.length,
    trackedViolations: trackedResult.violations,
    staleExceptions: trackedResult.staleExceptions,
    depViolations,
    localeDisallowed: localeResult.disallowed,
    localeMissing: localeResult.missing,
    importViolations,
  };
}

function main() {
  const result = runBoundaryChecks(process.cwd());
  if (result.ok) {
    console.log(
      `[check-slim-boundaries] OK — ${result.trackedFilesCount} tracked files, ` +
        `${result.manifestsCount} manifests, ${result.sourceFilesCount} source files checked`
    );
    return;
  }

  console.error("[check-slim-boundaries] FAIL — boundary violations detected:");
  if (result.trackedViolations.length > 0) {
    console.error(`  Excluded tracked files (${result.trackedViolations.length}):`);
    for (const f of result.trackedViolations) console.error(`    ✗ ${f}`);
  }
  if (result.staleExceptions.length > 0) {
    console.error(`  Stale allowlistedTrackedExceptions (${result.staleExceptions.length}):`);
    for (const f of result.staleExceptions) console.error(`    ✗ ${f}`);
  }
  if (result.depViolations.length > 0) {
    console.error(`  Forbidden dependencies (${result.depViolations.length}):`);
    for (const v of result.depViolations) {
      console.error(`    ✗ ${v.manifest} [${v.section}]: ${v.dependency}`);
    }
  }
  if (result.localeDisallowed.length > 0 || result.localeMissing.length > 0) {
    for (const f of result.localeDisallowed) console.error(`    ✗ Disallowed locale file: ${f}`);
    for (const l of result.localeMissing) console.error(`    ✗ Missing allowed locale: ${l}.json`);
  }
  if (result.importViolations.length > 0) {
    console.error(`  Forbidden imports (${result.importViolations.length}):`);
    for (const v of result.importViolations) {
      console.error(`    ✗ ${v.file}: "${v.specifier}" (matches "${v.pattern}")`);
    }
  }
  process.exit(1);
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  main();
}
