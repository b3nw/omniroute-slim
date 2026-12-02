#!/usr/bin/env node
/**
 * OmniRoute-Slim — Apply or verify the Slim i18n overlay (`src/i18n/slim-messages/*.json`).
 *
 * Keeps Slim-specific UI strings and behavioral overrides separated from upstream
 * `src/i18n/messages/*.json` catalogs so upstream syncs can replace base catalogs
 * cleanly without clobbering Slim copy.
 *
 * Usage:
 *   node scripts/i18n/apply-slim-messages.mjs
 *   node scripts/i18n/apply-slim-messages.mjs --from-upstream <git-ref>
 *   node scripts/i18n/apply-slim-messages.mjs --check
 */

import { execFileSync } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(SCRIPT_DIR, "..", "..");
const CONFIG_PATH = path.join(ROOT, "config", "i18n.json");
const MESSAGES_DIR = path.join(ROOT, "src", "i18n", "messages");
const SLIM_MESSAGES_DIR = path.join(ROOT, "src", "i18n", "slim-messages");

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function getSafeOwnProperty(obj, key) {
  if (!isPlainObject(obj) || FORBIDDEN_KEYS.has(key)) return undefined;
  if (!Object.prototype.hasOwnProperty.call(obj, key)) return undefined;
  const entry = Object.entries(obj).find(([k]) => k === key);
  return entry ? entry[1] : undefined;
}

function setSafeOwnProperty(obj, key, value) {
  if (FORBIDDEN_KEYS.has(key)) return;
  Object.defineProperty(obj, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function sanitizeClone(value) {
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeClone(item));
  }
  if (!isPlainObject(value)) {
    return value;
  }
  const out = {};
  for (const [key, child] of Object.entries(value)) {
    if (FORBIDDEN_KEYS.has(key)) continue;
    setSafeOwnProperty(out, key, sanitizeClone(child));
  }
  return out;
}

/**
 * Non-mutating deep merge where `overlay` wins over `base` for all leaves.
 * Guards against prototype pollution by ignoring `__proto__`, `constructor`,
 * and `prototype`.
 */
export function deepMergeOverlay(base, overlay) {
  if (!isPlainObject(overlay)) {
    return sanitizeClone(overlay);
  }
  const result = isPlainObject(base) ? sanitizeClone(base) : {};
  for (const [key, overlayValue] of Object.entries(overlay)) {
    if (FORBIDDEN_KEYS.has(key)) continue;
    const baseValue = getSafeOwnProperty(result, key);
    if (isPlainObject(overlayValue) && isPlainObject(baseValue)) {
      setSafeOwnProperty(result, key, deepMergeOverlay(baseValue, overlayValue));
    } else {
      setSafeOwnProperty(result, key, sanitizeClone(overlayValue));
    }
  }
  return result;
}

function collectLeafDiffs(slimNode, targetNode, prefix, diffs) {
  if (!isPlainObject(slimNode)) {
    const matches =
      targetNode !== undefined && JSON.stringify(slimNode) === JSON.stringify(targetNode);
    if (!matches) {
      diffs.push({
        key: prefix,
        expected: slimNode,
        actual: targetNode,
      });
    }
    return;
  }

  for (const [key, child] of Object.entries(slimNode)) {
    if (FORBIDDEN_KEYS.has(key)) continue;
    const nextPrefix = prefix ? `${prefix}.${key}` : key;
    const targetChild = getSafeOwnProperty(targetNode, key);
    collectLeafDiffs(child, targetChild, nextPrefix, diffs);
  }
}

export function checkOverlayMatches(messages, slimOverlay) {
  const diffs = [];
  collectLeafDiffs(slimOverlay, messages, "", diffs);
  return diffs;
}

function parseArgs(argv) {
  const opts = {
    check: false,
    fromUpstream: null,
  };
  const args = argv.slice(2);
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--check") {
      opts.check = true;
    } else if (arg === "--from-upstream") {
      const next = args[i + 1];
      if (!next || next.startsWith("--")) {
        throw new Error("--from-upstream requires a <git-ref> argument");
      }
      opts.fromUpstream = next;
      i += 1;
    } else if (arg.startsWith("--from-upstream=")) {
      const ref = arg.slice("--from-upstream=".length);
      if (!ref) {
        throw new Error("--from-upstream requires a non-empty <git-ref>");
      }
      opts.fromUpstream = ref;
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        [
          "Usage: node scripts/i18n/apply-slim-messages.mjs [options]",
          "",
          "  --from-upstream <git-ref>  Load base catalogs from <git-ref>:src/i18n/messages/<loc>.json",
          "  --check                    Verify every slim-messages leaf matches messages/<loc>.json",
          "  -h, --help                 Show this help message",
        ].join("\n")
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (opts.check && opts.fromUpstream) {
    throw new Error("--check cannot be combined with --from-upstream");
  }
  return opts;
}

async function loadTier1Locales(rootDir = ROOT) {
  const raw = await fs.readFile(path.join(rootDir, "config", "i18n.json"), "utf8");
  const cfg = JSON.parse(raw);
  if (!Array.isArray(cfg.locales) || cfg.locales.length === 0) {
    throw new Error("config/i18n.json: missing locales[]");
  }
  return cfg.locales.map((entry) => entry.code);
}

function readJsonFromGitRef(gitRef, locale, rootDir = ROOT) {
  const raw = execFileSync(
    "git",
    ["-C", rootDir, "show", `${gitRef}:src/i18n/messages/${locale}.json`],
    { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 }
  );
  return JSON.parse(raw);
}

async function readJsonFile(filePath) {
  const raw = await fs.readFile(filePath, "utf8");
  return JSON.parse(raw);
}

export async function runCli(argv = process.argv, rootDir = ROOT) {
  const opts = parseArgs(argv);
  const locales = await loadTier1Locales(rootDir);
  const messagesDir = path.join(rootDir, "src", "i18n", "messages");
  const slimDir = path.join(rootDir, "src", "i18n", "slim-messages");

  if (opts.check) {
    let totalDiffs = 0;
    for (const locale of locales) {
      const msgPath = path.join(messagesDir, `${locale}.json`);
      const slimPath = path.join(slimDir, `${locale}.json`);
      const [messages, slimOverlay] = await Promise.all([
        readJsonFile(msgPath),
        readJsonFile(slimPath),
      ]);
      const diffs = checkOverlayMatches(messages, slimOverlay);
      if (diffs.length > 0) {
        totalDiffs += diffs.length;
        console.error(`[apply-slim-messages] ${locale}: ${diffs.length} mismatch(es):`);
        for (const diff of diffs) {
          console.error(
            `  - ${diff.key}: expected ${JSON.stringify(diff.expected)}, got ${JSON.stringify(diff.actual)}`
          );
        }
      }
    }
    if (totalDiffs > 0) {
      return 1;
    }
    console.log(
      `[apply-slim-messages] OK — all ${locales.length} Tier-1 catalogs match slim-messages overlays.`
    );
    return 0;
  }

  for (const locale of locales) {
    const msgPath = path.join(messagesDir, `${locale}.json`);
    const slimPath = path.join(slimDir, `${locale}.json`);
    const baseMessages = opts.fromUpstream
      ? readJsonFromGitRef(opts.fromUpstream, locale, rootDir)
      : await readJsonFile(msgPath);
    const slimOverlay = await readJsonFile(slimPath);
    const merged = deepMergeOverlay(baseMessages, slimOverlay);
    await fs.writeFile(msgPath, `${JSON.stringify(merged, null, 2)}\n`, "utf8");
    console.log(
      `[apply-slim-messages] ${locale}: merged slim overlay${opts.fromUpstream ? ` onto ${opts.fromUpstream}` : ""}`
    );
  }
  return 0;
}

const isEntrypoint =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isEntrypoint) {
  runCli()
    .then((code) => {
      process.exit(code);
    })
    .catch((err) => {
      console.error("[apply-slim-messages] ERROR:", err instanceof Error ? err.message : err);
      process.exit(1);
    });
}
