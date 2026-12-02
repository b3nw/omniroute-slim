#!/usr/bin/env node
// scripts/upstream/sync-filtered-upstream.mjs
// Per-File True Upstream Ancestor Filtered 3-Way Sync for OmniRoute-Slim.
//
// Builds filtered upstream trees against ops/slim-exclusions.json, classifies
// every file relative to HEAD and true per-file upstream ancestors, optionally
// updates a synthetic vendor branch via git mktree + commit-tree, and applies
// safe fast-forward or 0-conflict 3-way merges into the working tree.

import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const DEFAULT_TARGET_REF = "cheap-inference/release/v3.8.55";
export const DEFAULT_ANCESTOR_REFS = [
  "cheap-inference/release/v3.8.50",
  "cheap-inference/release/v3.8.51",
  "cheap-inference/release/v3.8.52",
  "cheap-inference/release/v3.8.53",
  "cheap-inference/release/v3.8.54",
];
export const DEFAULT_VENDOR_BRANCH = "vendor/upstream-slim";
export const B3NW_NAME = "b3nw";
export const B3NW_EMAIL = "189466+b3nw@users.noreply.github.com";

/**
 * Normalizes a POSIX-style relative repository path.
 * @param {string} filePath
 * @returns {string}
 */
export function normalizeRepoPath(filePath) {
  return String(filePath || "")
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/\/+$/, "");
}

function escapeRegexLiteral(ch) {
  return ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function convertSegmentPattern(segment) {
  let out = "";
  let i = 0;
  while (i < segment.length) {
    const ch = segment[i];
    if (ch === "!" && segment[i + 1] === "(") {
      const closeIdx = findMatchingParen(segment, i + 1);
      if (closeIdx !== -1) {
        const inner = segment.slice(i + 2, closeIdx);
        const alts = splitTopLevelPipes(inner).map((alt) => convertSegmentPattern(alt));
        const tailPattern = convertSegmentPattern(segment.slice(closeIdx + 1));
        out += `(?:(?!(?:${alts.join("|")})${tailPattern}(?:/|$))[^/]*)`;
        i = closeIdx + 1;
        continue;
      }
    }
    if (ch === "{") {
      const closeIdx = findMatchingBrace(segment, i);
      if (closeIdx !== -1) {
        const inner = segment.slice(i + 1, closeIdx);
        const alts = splitTopLevelCommas(inner).map((alt) => convertSegmentPattern(alt));
        out += `(?:${alts.join("|")})`;
        i = closeIdx + 1;
        continue;
      }
    }
    if (ch === "*") {
      out += "[^/]*";
      i += 1;
      continue;
    }
    if (ch === "?") {
      out += "[^/]";
      i += 1;
      continue;
    }
    out += escapeRegexLiteral(ch);
    i += 1;
  }
  return out;
}

function findMatchingParen(str, openIdx) {
  let depth = 0;
  for (let i = openIdx; i < str.length; i++) {
    if (str[i] === "(") depth += 1;
    else if (str[i] === ")") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function findMatchingBrace(str, openIdx) {
  let depth = 0;
  for (let i = openIdx; i < str.length; i++) {
    if (str[i] === "{") depth += 1;
    else if (str[i] === "}") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function splitTopLevelPipes(str) {
  return splitTopLevelDelim(str, "|");
}

function splitTopLevelCommas(str) {
  return splitTopLevelDelim(str, ",");
}

function splitTopLevelDelim(str, delim) {
  const parts = [];
  let depthParen = 0;
  let depthBrace = 0;
  let start = 0;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (ch === "(") depthParen += 1;
    else if (ch === ")" && depthParen > 0) depthParen -= 1;
    else if (ch === "{") depthBrace += 1;
    else if (ch === "}" && depthBrace > 0) depthBrace -= 1;
    else if (ch === delim && depthParen === 0 && depthBrace === 0) {
      parts.push(str.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(str.slice(start));
  return parts;
}

/**
 * Converts a glob pattern (supporting `**`, `*`, `?`, `{a,b}`, and `!(a|b)`)
 * into a RegExp matching normalized repository relative paths.
 * @param {string} glob
 * @returns {RegExp}
 */
export function globToRegExp(glob) {
  const normalized = normalizeRepoPath(glob);
  if (!normalized) return /^$/;
  const segments = normalized.split("/");
  let regexStr = "^";
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const isLast = i === segments.length - 1;
    if (seg === "**") {
      if (isLast) {
        regexStr += i === 0 ? ".*" : "(?:/.*)?";
      } else {
        regexStr += i === 0 ? "(?:.*/)?" : "/(?:.*/)?";
      }
      continue;
    }
    if (i > 0 && segments[i - 1] !== "**") {
      regexStr += "/";
    }
    regexStr += convertSegmentPattern(seg);
  }
  regexStr += "$";
  return new RegExp(regexStr);
}

/**
 * Checks whether `filePath` matches any glob in `globs`.
 * @param {string} filePath
 * @param {string[]} globs
 * @returns {boolean}
 */
export function matchesAnyGlob(filePath, globs = []) {
  const normalized = normalizeRepoPath(filePath);
  for (const glob of globs) {
    if (globToRegExp(glob).test(normalized)) return true;
  }
  return false;
}

/**
 * Loads and parses `ops/slim-exclusions.json`.
 * @param {string} [root]
 * @returns {object}
 */
export function loadSlimExclusions(root = process.cwd()) {
  const manifestPath = path.join(root, "ops", "slim-exclusions.json");
  return JSON.parse(fs.readFileSync(manifestPath, "utf8"));
}

/**
 * Determines whether a path is allowed inside OmniRoute-Slim (i.e. not excluded
 * by `excludedPathGlobs` and, for `src/i18n/messages/*.json`, in `allowedLocales`).
 * @param {string} filePath
 * @param {{ excludedPathGlobs?: string[], allowedLocales?: string[] }} exclusions
 * @returns {boolean}
 */
export function isPathAllowedInSlim(filePath, exclusions) {
  const normalized = normalizeRepoPath(filePath);
  const localeMatch = /^src\/i18n\/messages\/([^/]+)\.json$/.exec(normalized);
  if (localeMatch) {
    const allowed = new Set(exclusions.allowedLocales || []);
    if (!allowed.has(localeMatch[1])) return false;
  }
  if (matchesAnyGlob(normalized, exclusions.excludedPathGlobs || [])) {
    return false;
  }
  return true;
}

/**
 * Checks whether a path is protected by `slimProtectedPaths`.
 * @param {string} filePath
 * @param {{ slimProtectedPaths?: string[] }} exclusions
 * @returns {boolean}
 */
export function isSlimProtectedPath(filePath, exclusions) {
  return matchesAnyGlob(filePath, exclusions.slimProtectedPaths || []);
}

/**
 * Checks whether `filePath` matches any `--paths` prefix filter.
 * Empty/absent prefix list matches all paths.
 * @param {string} filePath
 * @param {string[] | undefined} prefixes
 * @returns {boolean}
 */
export function matchesPathPrefixes(filePath, prefixes) {
  if (!prefixes || prefixes.length === 0) return true;
  const normalized = normalizeRepoPath(filePath);
  return prefixes.some((raw) => {
    const clean = normalizeRepoPath(raw);
    if (!clean) return false;
    return normalized === clean || normalized.startsWith(`${clean}/`);
  });
}

/**
 * Parses `git ls-tree -r` output into a Map keyed by repository path.
 * Supports both NUL-delimited (`-z`) and newline-delimited output.
 * @param {string} raw
 * @returns {Map<string, { mode: string, type: string, sha: string }>}
 */
export function parseLsTreeOutput(raw) {
  const map = new Map();
  if (!raw) return map;
  const records = raw.includes("\0") ? raw.split("\0") : raw.split(/\r?\n/);
  for (const record of records) {
    if (!record) continue;
    const tabIdx = record.indexOf("\t");
    if (tabIdx === -1) continue;
    const meta = record.slice(0, tabIdx).trim();
    const filePath = normalizeRepoPath(record.slice(tabIdx + 1));
    const [mode, type, sha] = meta.split(/\s+/);
    if (!mode || !type || !sha || !filePath) continue;
    map.set(filePath, { mode, type, sha });
  }
  return map;
}

/**
 * Classifies a single file path across HEAD, upstream target, and per-file ancestors.
 * `ancestorEntries` should be ordered from newest ancestor to oldest ancestor.
 *
 * @param {{
 *   filePath: string,
 *   headEntry?: { mode: string, type: string, sha: string } | null,
 *   targetEntry?: { mode: string, type: string, sha: string } | null,
 *   ancestorEntries?: Array<{ ref: string, entry: { mode: string, type: string, sha: string } }>,
 *   exclusions: object,
 * }} params
 * @returns {{
 *   path: string,
 *   category: string,
 *   matchedAncestor?: { ref: string, sha: string } | null,
 * }}
 */
export function classifyFileChange({
  filePath,
  headEntry = null,
  targetEntry = null,
  ancestorEntries = [],
  exclusions,
}) {
  const normalized = normalizeRepoPath(filePath);
  if (!isPathAllowedInSlim(normalized, exclusions)) {
    return { path: normalized, category: "excluded" };
  }
  if (isSlimProtectedPath(normalized, exclusions)) {
    return { path: normalized, category: "protected" };
  }
  if (headEntry && targetEntry) {
    if (headEntry.sha === targetEntry.sha && headEntry.mode === targetEntry.mode) {
      return { path: normalized, category: "identical" };
    }
    const headAnc = ancestorEntries.find(
      (a) => a.entry.sha === headEntry.sha && a.entry.mode === headEntry.mode
    );
    if (headAnc) {
      return {
        path: normalized,
        category: "fast-forward",
        matchedAncestor: { ref: headAnc.ref, sha: headAnc.entry.sha },
      };
    }
    const targetAnc = ancestorEntries.find(
      (a) => a.entry.sha === targetEntry.sha && a.entry.mode === targetEntry.mode
    );
    if (targetAnc) {
      return {
        path: normalized,
        category: "slim-ahead",
        matchedAncestor: { ref: targetAnc.ref, sha: targetAnc.entry.sha },
      };
    }
    if (ancestorEntries.length === 0) {
      return { path: normalized, category: "both-added", matchedAncestor: null };
    }
    const newestAnc = ancestorEntries[0];
    return {
      path: normalized,
      category: "diverged",
      matchedAncestor: { ref: newestAnc.ref, sha: newestAnc.entry.sha },
    };
  }
  if (!headEntry && targetEntry) {
    if (ancestorEntries.length === 0) {
      return { path: normalized, category: "upstream-new" };
    }
    return {
      path: normalized,
      category: "deleted-in-slim",
      matchedAncestor: { ref: ancestorEntries[0].ref, sha: ancestorEntries[0].entry.sha },
    };
  }
  if (headEntry && !targetEntry) {
    const headAnc = ancestorEntries.find((a) => a.entry.sha === headEntry.sha);
    if (headAnc) {
      return {
        path: normalized,
        category: "deleted-upstream",
        matchedAncestor: { ref: headAnc.ref, sha: headAnc.entry.sha },
      };
    }
    return { path: normalized, category: "slim-only" };
  }
  return { path: normalized, category: "identical" };
}

/**
 * Parses CLI flags for `sync-filtered-upstream.mjs`.
 * @param {string[]} argv
 */
export function parseCliArgs(argv) {
  const opts = {
    target: DEFAULT_TARGET_REF,
    ancestorRefs: [...DEFAULT_ANCESTOR_REFS],
    vendorBranch: DEFAULT_VENDOR_BRANCH,
    paths: [],
    dryRun: false,
    report: null,
    updateVendorBranch: false,
    applyFastForward: false,
    applyClean3Way: false,
    allowConflicts: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--target" && argv[i + 1]) {
      opts.target = argv[++i];
    } else if (arg === "--ancestor-refs" && argv[i + 1]) {
      opts.ancestorRefs = argv[++i]
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (arg === "--vendor-branch" && argv[i + 1]) {
      opts.vendorBranch = argv[++i];
    } else if (arg === "--paths" && argv[i + 1]) {
      opts.paths = argv[++i]
        .split(",")
        .map((s) => normalizeRepoPath(s.trim()))
        .filter(Boolean);
    } else if (arg === "--dry-run") {
      opts.dryRun = true;
    } else if (arg === "--report" && argv[i + 1]) {
      opts.report = argv[++i];
    } else if (arg === "--update-vendor-branch") {
      opts.updateVendorBranch = true;
    } else if (arg === "--apply-fast-forward") {
      opts.applyFastForward = true;
    } else if (arg === "--apply-clean-3way") {
      opts.applyClean3Way = true;
    } else if (arg === "--allow-conflicts") {
      opts.allowConflicts = true;
    } else if (arg === "--help" || arg === "-h") {
      opts.help = true;
    }
  }
  return opts;
}

function gitText(repoRoot, args, input = undefined) {
  return execFileSync("git", ["-C", repoRoot, ...args], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    input,
  });
}

function gitBuffer(repoRoot, args) {
  return execFileSync("git", ["-C", repoRoot, ...args], {
    maxBuffer: 64 * 1024 * 1024,
  });
}

function readTreeMap(repoRoot, ref) {
  const raw = gitText(repoRoot, ["ls-tree", "-r", "-z", ref]);
  return parseLsTreeOutput(raw);
}

/**
 * Builds a synthetic git tree object bottom-up using `git mktree` from a flat
 * `Map<filePath, { mode, type, sha }>`.
 * @param {string} repoRoot
 * @param {Map<string, { mode: string, type: string, sha: string }>} entriesMap
 * @returns {string}
 */
export function buildTreeViaMktree(repoRoot, entriesMap) {
  const rootNode = { dirs: new Map(), files: new Map() };

  for (const [filePath, entry] of entriesMap.entries()) {
    const parts = filePath.split("/");
    let cur = rootNode;
    for (let i = 0; i < parts.length - 1; i++) {
      const dirName = parts[i];
      if (!cur.dirs.has(dirName)) {
        cur.dirs.set(dirName, { dirs: new Map(), files: new Map() });
      }
      cur = cur.dirs.get(dirName);
    }
    cur.files.set(parts[parts.length - 1], entry);
  }

  function writeNode(node) {
    const lines = [];
    for (const [dirName, childNode] of node.dirs.entries()) {
      const childTreeSha = writeNode(childNode);
      lines.push(`040000 tree ${childTreeSha}\t${dirName}`);
    }
    for (const [fileName, entry] of node.files.entries()) {
      lines.push(`${entry.mode} ${entry.type} ${entry.sha}\t${fileName}`);
    }
    const payload = lines.join("\n") + (lines.length ? "\n" : "");
    return gitText(repoRoot, ["mktree"], payload).trim();
  }

  return writeNode(rootNode);
}

function createVendorCommit(repoRoot, treeSha, parentSha, message) {
  const args = ["commit-tree", treeSha];
  if (parentSha) args.push("-p", parentSha);
  args.push("-m", message);
  return execFileSync("git", ["-C", repoRoot, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: B3NW_NAME,
      GIT_AUTHOR_EMAIL: B3NW_EMAIL,
      GIT_COMMITTER_NAME: B3NW_NAME,
      GIT_COMMITTER_EMAIL: B3NW_EMAIL,
    },
  }).trim();
}

/**
 * Validates that `relPath` is a safe relative path within `repoRoot` and that
 * no existing path component (intermediate directory or target leaf) is a
 * symlink or invalid file/directory collision.
 * @param {string} repoRoot
 * @param {string} relPath
 * @returns {string} Absolute destination path inside `repoRoot`
 */
export function assertSafeTargetPath(repoRoot, relPath) {
  if (typeof relPath !== "string" || !relPath) {
    throw new Error(`Unsafe empty target path: ${String(relPath)}`);
  }
  if (relPath.includes("\0") || relPath.includes("\\")) {
    throw new Error(`Unsafe characters in target path: "${relPath}"`);
  }
  if (path.posix.isAbsolute(relPath) || path.isAbsolute(relPath)) {
    throw new Error(`Refusing absolute target path: "${relPath}"`);
  }
  const segments = relPath.split("/");
  for (const seg of segments) {
    if (!seg || seg === "." || seg === "..") {
      throw new Error(`Refusing unsafe relative path segment in "${relPath}"`);
    }
  }

  const realRoot = fs.realpathSync(repoRoot);
  let cur = realRoot;
  for (let i = 0; i < segments.length; i++) {
    cur = path.join(cur, segments[i]);
    const isLeaf = i === segments.length - 1;
    let stat;
    try {
      stat = fs.lstatSync(cur);
    } catch (err) {
      if (err && err.code === "ENOENT") {
        break;
      }
      throw err;
    }
    if (stat.isSymbolicLink()) {
      const partial = segments.slice(0, i + 1).join("/");
      throw new Error(
        `Refusing to write through symlink at "${relPath}" (symlink component "${partial}")`
      );
    }
    if (!isLeaf && !stat.isDirectory()) {
      const partial = segments.slice(0, i + 1).join("/");
      throw new Error(`Expected directory at "${partial}" when writing "${relPath}"`);
    }
    if (isLeaf && stat.isDirectory()) {
      throw new Error(`Refusing to overwrite directory at destination "${relPath}"`);
    }
  }

  const absTarget = path.resolve(realRoot, relPath);
  const relFromRoot = path.relative(realRoot, absTarget);
  if (!relFromRoot || relFromRoot.startsWith("..") || path.isAbsolute(relFromRoot)) {
    throw new Error(`Target path escapes repository root: "${relPath}"`);
  }
  return absTarget;
}

function isInsideRealRoot(realRoot, candidatePath) {
  return candidatePath === realRoot || candidatePath.startsWith(`${realRoot}${path.sep}`);
}

/**
 * Validates that a Git symlink blob (`mode === "120000"`) resolves strictly
 * inside `repoRoot`, walking every target segment and following on-disk and
 * planned symlinks up to a bounded hop count.
 * @param {string} repoRoot
 * @param {string} relPath
 * @param {Buffer} buf
 * @param {Map<string, string>} [plannedSymlinks]
 * @returns {string}
 */
export function validateGitSymlinkTarget(repoRoot, relPath, buf, plannedSymlinks = new Map()) {
  const linkTarget = buf.toString("utf8").replace(/\r?\n$/, "");
  if (!linkTarget || linkTarget.includes("\0") || linkTarget.includes("\\")) {
    throw new Error(`Refusing unsafe symlink target for "${relPath}"`);
  }
  if (linkTarget.startsWith("/") || path.isAbsolute(linkTarget)) {
    throw new Error(`Refusing absolute symlink target "${linkTarget}" for "${relPath}"`);
  }

  const realRoot = fs.realpathSync(repoRoot);
  const parentDir = path.posix.dirname(normalizeRepoPath(relPath));
  const curSegments = parentDir === "." ? [] : parentDir.split("/");
  const pending = linkTarget.split("/");
  let hops = 0;
  const maxHops = 40;

  while (pending.length > 0) {
    const seg = pending.shift();
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (curSegments.length === 0) {
        throw new Error(
          `Refusing symlink entry "${relPath}" pointing outside repository: "${linkTarget}"`
        );
      }
      curSegments.pop();
      continue;
    }

    curSegments.push(seg);
    const curRel = curSegments.join("/");

    if (plannedSymlinks.has(curRel)) {
      hops += 1;
      if (hops > maxHops) {
        throw new Error(`Refusing cyclic or overly deep symlink target for "${relPath}"`);
      }
      const plannedTarget = plannedSymlinks.get(curRel);
      if (!plannedTarget || plannedTarget.startsWith("/") || path.isAbsolute(plannedTarget)) {
        throw new Error(
          `Refusing symlink entry "${relPath}" traversing unsafe planned symlink "${curRel}"`
        );
      }
      curSegments.pop();
      pending.unshift(...plannedTarget.split("/"));
      continue;
    }

    const absCur = path.join(realRoot, ...curSegments);
    let stat;
    try {
      stat = fs.lstatSync(absCur);
    } catch (err) {
      if (err && err.code === "ENOENT") {
        continue;
      }
      throw err;
    }

    if (stat.isSymbolicLink()) {
      hops += 1;
      if (hops > maxHops) {
        throw new Error(`Refusing cyclic or overly deep symlink target for "${relPath}"`);
      }
      const onDiskTarget = fs.readlinkSync(absCur);
      if (onDiskTarget.startsWith("/") || path.isAbsolute(onDiskTarget)) {
        const resolvedAbs = path.normalize(onDiskTarget);
        if (!isInsideRealRoot(realRoot, resolvedAbs)) {
          throw new Error(
            `Refusing symlink entry "${relPath}" pointing outside repository via "${curRel}"`
          );
        }
        const relInside = path.relative(realRoot, resolvedAbs);
        curSegments.length = 0;
        if (relInside) pending.unshift(...relInside.split(path.sep));
      } else {
        curSegments.pop();
        pending.unshift(...onDiskTarget.replace(/\\/g, "/").split("/"));
      }
      continue;
    }

    const realCur = fs.realpathSync(absCur);
    if (!isInsideRealRoot(realRoot, realCur)) {
      throw new Error(
        `Refusing symlink entry "${relPath}" resolving outside repository at "${curRel}"`
      );
    }
  }

  return linkTarget;
}

/**
 * Parses `git status --porcelain=v1 -z` output into `{ path, status }` entries,
 * handling rename/copy second-path records accurately.
 * @param {string} raw
 * @returns {Array<{ path: string, status: string }>}
 */
export function parseGitStatusPorcelainZ(raw) {
  if (!raw) return [];
  const tokens = raw.split("\0");
  const entries = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (!token) continue;
    if (token.length < 4) continue;
    const status = token.slice(0, 2);
    const filePath = normalizeRepoPath(token.slice(3));
    if (filePath) entries.push({ path: filePath, status });
    if ((status[0] === "R" || status[0] === "C") && i + 1 < tokens.length) {
      const origPath = normalizeRepoPath(tokens[++i]);
      if (origPath) entries.push({ path: origPath, status });
    }
  }
  return entries;
}

/**
 * Checks whether any planned destination path has staged, unstaged, or untracked
 * local changes (or an existing untracked/ignored file on disk for new files).
 * @param {string} repoRoot
 * @param {string[]} candidatePaths
 * @param {Map<string, object>} headMap
 * @returns {Array<{ path: string, status: string }>}
 */
export function findDirtyTargetConflicts(repoRoot, candidatePaths, headMap) {
  const raw = gitText(repoRoot, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
  const dirtyEntries = parseGitStatusPorcelainZ(raw);
  const conflicts = [];
  const seen = new Set();

  for (const rawCandidate of candidatePaths) {
    const candidate = normalizeRepoPath(rawCandidate);
    for (const dirty of dirtyEntries) {
      const collides =
        dirty.path === candidate ||
        dirty.path.startsWith(`${candidate}/`) ||
        candidate.startsWith(`${dirty.path}/`);
      if (collides && !seen.has(candidate)) {
        seen.add(candidate);
        conflicts.push({ path: candidate, status: dirty.status });
      }
    }
    if (!seen.has(candidate) && !headMap.has(candidate)) {
      const absCandidate = path.resolve(repoRoot, candidate);
      try {
        fs.lstatSync(absCandidate);
        seen.add(candidate);
        conflicts.push({ path: candidate, status: "?? (existing-on-disk)" });
      } catch (err) {
        if (!err || err.code !== "ENOENT") throw err;
      }
    }
  }

  return conflicts;
}

function writeWorkingTreeFile(repoRoot, filePath, buf, mode, plannedSymlinks = new Map()) {
  const absPath = assertSafeTargetPath(repoRoot, filePath);
  if (mode === "120000") {
    const linkTarget = validateGitSymlinkTarget(repoRoot, filePath, buf, plannedSymlinks);
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    try {
      const st = fs.lstatSync(absPath);
      if (st.isFile() || st.isSymbolicLink()) fs.unlinkSync(absPath);
    } catch (err) {
      if (!err || err.code !== "ENOENT") throw err;
    }
    fs.symlinkSync(linkTarget, absPath);
    return;
  }
  if (mode !== "100644" && mode !== "100755") {
    throw new Error(`Refusing unsupported git tree mode "${mode}" for "${filePath}"`);
  }
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  fs.writeFileSync(absPath, buf);
  if (mode === "100755") {
    fs.chmodSync(absPath, 0o755);
  }
}

function tryClean3WayMerge({
  repoRoot,
  filePath,
  headSha,
  targetSha,
  ancestorShas,
  allowConflicts,
}) {
  const headBuf = gitBuffer(repoRoot, ["cat-file", "-p", headSha]);
  const targetBuf = gitBuffer(repoRoot, ["cat-file", "-p", targetSha]);
  if (headBuf.includes(0) || targetBuf.includes(0)) {
    return { ok: false, reason: "binary_file" };
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "slim-3way-"));
  try {
    const oursPath = path.join(tmpDir, "ours");
    const basePath = path.join(tmpDir, "base");
    const theirsPath = path.join(tmpDir, "theirs");
    fs.writeFileSync(oursPath, headBuf);
    fs.writeFileSync(theirsPath, targetBuf);

    let fallbackResult = null;
    for (const anc of ancestorShas) {
      const baseBuf = gitBuffer(repoRoot, ["cat-file", "-p", anc.sha]);
      if (baseBuf.includes(0)) continue;
      fs.writeFileSync(basePath, baseBuf);

      const res = spawnSync(
        "git",
        [
          "merge-file",
          "-p",
          "-L",
          "HEAD",
          "-L",
          anc.ref,
          "-L",
          "upstream",
          oursPath,
          basePath,
          theirsPath,
        ],
        { maxBuffer: 32 * 1024 * 1024 }
      );

      if (res.status === 0) {
        return {
          ok: true,
          ancestorRef: anc.ref,
          ancestorSha: anc.sha,
          mergedBuf: res.stdout,
        };
      }
      if (!fallbackResult && res.status !== null && res.status > 0 && res.status < 128) {
        fallbackResult = {
          ok: false,
          conflicts: res.status,
          ancestorRef: anc.ref,
          ancestorSha: anc.sha,
          mergedBuf: res.stdout,
        };
      }
    }

    if (allowConflicts && fallbackResult) {
      return { ...fallbackResult, wroteConflictMarkers: true };
    }
    return fallbackResult || { ok: false, reason: "merge_conflicts", filePath };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function buildFilteredAncestorMap(headMap, targetMap, ancestorMaps, exclusions) {
  const filteredBase = new Map();
  const orderedNewToOld = [...ancestorMaps].reverse();
  const allPaths = new Set();
  for (const { map } of ancestorMaps) {
    for (const p of map.keys()) {
      if (isPathAllowedInSlim(p, exclusions)) allPaths.add(p);
    }
  }
  for (const p of allPaths) {
    const headEntry = headMap.get(p);
    let chosen = null;
    if (headEntry) {
      const matched = orderedNewToOld.find((a) => {
        const e = a.map.get(p);
        return e && e.sha === headEntry.sha;
      });
      if (matched) chosen = matched.map.get(p);
    }
    if (!chosen) {
      const newest = orderedNewToOld.find((a) => a.map.has(p));
      if (newest) chosen = newest.map.get(p);
    }
    if (chosen && (targetMap.has(p) || headMap.has(p))) {
      filteredBase.set(p, chosen);
    }
  }
  return filteredBase;
}

export function runSync(opts, repoRoot = process.cwd()) {
  const exclusions = loadSlimExclusions(repoRoot);
  const headSha = gitText(repoRoot, ["rev-parse", "HEAD"]).trim();
  const targetSha = gitText(repoRoot, ["rev-parse", opts.target]).trim();

  const headMap = readTreeMap(repoRoot, "HEAD");
  const targetMap = readTreeMap(repoRoot, opts.target);
  const ancestorMaps = opts.ancestorRefs.map((ref) => ({
    ref,
    sha: gitText(repoRoot, ["rev-parse", ref]).trim(),
    map: readTreeMap(repoRoot, ref),
  }));
  const orderedAncestorsNewToOld = [...ancestorMaps].reverse();

  const allPaths = new Set([...headMap.keys(), ...targetMap.keys()]);
  const buckets = {
    excluded: [],
    protected: [],
    identical: [],
    fastForward: [],
    upstreamNew: [],
    deletedInSlim: [],
    diverged: [],
    slimAhead: [],
    slimOnly: [],
    deletedUpstream: [],
    bothAdded: [],
  };

  for (const filePath of [...allPaths].sort()) {
    const headEntry = headMap.get(filePath) || null;
    const targetEntry = targetMap.get(filePath) || null;
    const ancestorEntries = [];
    for (const anc of orderedAncestorsNewToOld) {
      const entry = anc.map.get(filePath);
      if (entry) ancestorEntries.push({ ref: anc.ref, entry });
    }
    const res = classifyFileChange({
      filePath,
      headEntry,
      targetEntry,
      ancestorEntries,
      exclusions,
    });
    const inPathScope = matchesPathPrefixes(filePath, opts.paths);
    const record = { ...res, inPathScope };
    if (res.category === "fast-forward") buckets.fastForward.push(record);
    else if (res.category === "upstream-new") buckets.upstreamNew.push(record);
    else if (res.category === "deleted-in-slim") buckets.deletedInSlim.push(record);
    else if (res.category === "slim-ahead") buckets.slimAhead.push(record);
    else if (res.category === "slim-only") buckets.slimOnly.push(record);
    else if (res.category === "deleted-upstream") buckets.deletedUpstream.push(record);
    else if (res.category === "both-added") buckets.bothAdded.push(record);
    else buckets[res.category].push(record);
  }

  let vendorBranchResult = null;
  if (opts.updateVendorBranch && !opts.dryRun) {
    const filteredTarget = new Map();
    for (const [p, entry] of targetMap.entries()) {
      if (isPathAllowedInSlim(p, exclusions)) filteredTarget.set(p, entry);
    }
    const filteredBase = buildFilteredAncestorMap(headMap, targetMap, ancestorMaps, exclusions);
    const baseTree = buildTreeViaMktree(repoRoot, filteredBase);
    const targetTree = buildTreeViaMktree(repoRoot, filteredTarget);
    const baseCommit = createVendorCommit(
      repoRoot,
      baseTree,
      null,
      `chore(upstream): filtered upstream ancestor base (${opts.ancestorRefs.join(", ")})`
    );
    const targetCommit = createVendorCommit(
      repoRoot,
      targetTree,
      baseCommit,
      `chore(upstream): filtered upstream snapshot (${opts.target})`
    );
    const refName = opts.vendorBranch.startsWith("refs/")
      ? opts.vendorBranch
      : `refs/heads/${opts.vendorBranch}`;
    gitText(repoRoot, ["update-ref", refName, targetCommit]);
    vendorBranchResult = {
      vendorBranch: refName,
      targetRef: opts.target,
      ancestorRefs: opts.ancestorRefs,
      baseTree,
      targetTree,
      baseCommit,
      targetCommit,
      baseFileCount: filteredBase.size,
      targetFileCount: filteredTarget.size,
    };
  }

  const applied = {
    fastForwardApplied: [],
    fastForwardSkipped: [],
    clean3WayApplied: [],
    clean3WayConflicted: [],
  };

  /** @type {Array<{ path: string, buf: Buffer, mode: string }>} */
  const plannedWrites = [];

  if (opts.applyFastForward) {
    const ffCandidates = [...buckets.fastForward, ...buckets.upstreamNew];
    for (const item of ffCandidates) {
      if (!item.inPathScope) {
        applied.fastForwardSkipped.push({ path: item.path, reason: "outside_paths_filter" });
        continue;
      }
      if (
        isSlimProtectedPath(item.path, exclusions) ||
        !isPathAllowedInSlim(item.path, exclusions)
      ) {
        applied.fastForwardSkipped.push({ path: item.path, reason: "protected_or_excluded" });
        continue;
      }
      const targetEntry = targetMap.get(item.path);
      if (!opts.dryRun) {
        const buf = gitBuffer(repoRoot, ["cat-file", "-p", targetEntry.sha]);
        plannedWrites.push({ path: item.path, buf, mode: targetEntry.mode });
      }
      applied.fastForwardApplied.push({
        path: item.path,
        category: item.category,
        dryRun: opts.dryRun,
      });
    }
  }

  if (opts.applyClean3Way) {
    for (const item of buckets.diverged) {
      if (!item.inPathScope) continue;
      if (
        isSlimProtectedPath(item.path, exclusions) ||
        !isPathAllowedInSlim(item.path, exclusions)
      ) {
        continue;
      }
      const headEntry = headMap.get(item.path);
      const targetEntry = targetMap.get(item.path);
      if (headEntry.mode === "120000" || targetEntry.mode === "120000") {
        applied.clean3WayConflicted.push({
          path: item.path,
          reason: "symlink_entry",
          conflicts: null,
          bestAncestorRef: null,
        });
        continue;
      }
      const seenShas = new Set();
      const ancestorShas = [];
      for (const anc of orderedAncestorsNewToOld) {
        const e = anc.map.get(item.path);
        if (e && !seenShas.has(e.sha)) {
          seenShas.add(e.sha);
          ancestorShas.push({ ref: anc.ref, sha: e.sha });
        }
      }
      const mergeRes = tryClean3WayMerge({
        repoRoot,
        filePath: item.path,
        headSha: headEntry.sha,
        targetSha: targetEntry.sha,
        ancestorShas,
        allowConflicts: opts.allowConflicts,
      });
      if (mergeRes.ok || mergeRes.wroteConflictMarkers) {
        if (!opts.dryRun) {
          plannedWrites.push({ path: item.path, buf: mergeRes.mergedBuf, mode: headEntry.mode });
        }
        applied.clean3WayApplied.push({
          path: item.path,
          ancestorRef: mergeRes.ancestorRef,
          ancestorSha: mergeRes.ancestorSha,
          wroteConflictMarkers: Boolean(mergeRes.wroteConflictMarkers),
          dryRun: opts.dryRun,
        });
      } else {
        applied.clean3WayConflicted.push({
          path: item.path,
          reason: mergeRes.reason || "merge_conflicts",
          conflicts: mergeRes.conflicts ?? null,
          bestAncestorRef: mergeRes.ancestorRef ?? null,
        });
      }
    }
  }

  if (!opts.dryRun && plannedWrites.length > 0) {
    const dirtyConflicts = findDirtyTargetConflicts(
      repoRoot,
      plannedWrites.map((w) => w.path),
      headMap
    );
    if (dirtyConflicts.length > 0) {
      const details = dirtyConflicts.map((c) => `  - ${c.path} [${c.status}]`).join("\n");
      throw new Error(
        `Aborting apply: destination path(s) have uncommitted, staged, or untracked local changes:\n${details}`
      );
    }

    const plannedSymlinks = new Map();
    for (const write of plannedWrites) {
      if (write.mode === "120000") {
        plannedSymlinks.set(
          normalizeRepoPath(write.path),
          write.buf.toString("utf8").replace(/\r?\n$/, "")
        );
      }
    }

    for (const write of plannedWrites) {
      assertSafeTargetPath(repoRoot, write.path);
      if (write.mode === "120000") {
        validateGitSymlinkTarget(repoRoot, write.path, write.buf, plannedSymlinks);
      } else if (write.mode !== "100644" && write.mode !== "100755") {
        throw new Error(`Refusing unsupported git tree mode "${write.mode}" for "${write.path}"`);
      }
    }

    for (const write of plannedWrites) {
      writeWorkingTreeFile(repoRoot, write.path, write.buf, write.mode, plannedSymlinks);
    }
  }

  const report = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    headSha,
    targetRef: opts.target,
    targetSha,
    ancestorRefs: opts.ancestorRefs,
    pathFilter: opts.paths,
    dryRun: opts.dryRun,
    counts: {
      totalHead: headMap.size,
      totalTarget: targetMap.size,
      excluded: buckets.excluded.length,
      protected: buckets.protected.length,
      identical: buckets.identical.length,
      fastForward: buckets.fastForward.length,
      upstreamNew: buckets.upstreamNew.length,
      deletedInSlim: buckets.deletedInSlim.length,
      diverged: buckets.diverged.length,
      slimAhead: buckets.slimAhead.length,
      slimOnly: buckets.slimOnly.length,
      deletedUpstream: buckets.deletedUpstream.length,
      bothAdded: buckets.bothAdded.length,
    },
    vendorBranch: vendorBranchResult,
    applied,
    actionable: {
      fastForward: buckets.fastForward.filter((i) => i.inPathScope),
      upstreamNew: buckets.upstreamNew.filter((i) => i.inPathScope),
      diverged: buckets.diverged.filter((i) => i.inPathScope),
      bothAdded: buckets.bothAdded.filter((i) => i.inPathScope),
      deletedUpstream: buckets.deletedUpstream.filter((i) => i.inPathScope),
      deletedInSlim: buckets.deletedInSlim.filter((i) => i.inPathScope),
      slimAhead: buckets.slimAhead.filter((i) => i.inPathScope),
      protected: buckets.protected.filter((i) => i.inPathScope),
    },
  };

  if (opts.report) {
    const absReport = path.resolve(repoRoot, opts.report);
    fs.mkdirSync(path.dirname(absReport), { recursive: true });
    fs.writeFileSync(absReport, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  }

  return report;
}

function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(
      [
        "Usage: node scripts/upstream/sync-filtered-upstream.mjs [options]",
        "  --target <ref>             Target upstream ref (default: cheap-inference/release/v3.8.55)",
        "  --ancestor-refs <csv>      Upstream ancestor refs for per-file base matching",
        "  --vendor-branch <ref>      Synthetic vendor branch name (default: vendor/upstream-slim)",
        "  --paths <csv-prefixes>     Optional comma-separated path prefix filter",
        "  --dry-run                  Classify/simulate without writing working tree or refs",
        "  --report <file>            Write JSON classification report to file",
        "  --update-vendor-branch     Build filtered T_base & T_target trees and update vendor branch",
        "  --apply-fast-forward       Apply clean fast-forward & upstream-new updates",
        "  --apply-clean-3way         Apply 0-conflict 3-way merges for diverged files in --paths",
      ].join("\n")
    );
    return;
  }

  try {
    const report = runSync(opts, process.cwd());
    if (report.vendorBranch) {
      console.log(JSON.stringify(report.vendorBranch, null, 2));
    } else {
      console.log(
        JSON.stringify(
          {
            targetRef: report.targetRef,
            dryRun: report.dryRun,
            counts: report.counts,
            appliedCounts: {
              fastForwardApplied: report.applied.fastForwardApplied.length,
              fastForwardSkipped: report.applied.fastForwardSkipped.length,
              clean3WayApplied: report.applied.clean3WayApplied.length,
              clean3WayConflicted: report.applied.clean3WayConflicted.length,
            },
          },
          null,
          2
        )
      );
    }
  } catch (err) {
    console.error(`[sync-filtered-upstream] ERROR: ${err?.message || String(err)}`);
    process.exitCode = 1;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  main();
}
