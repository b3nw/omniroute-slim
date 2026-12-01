import fs from "fs";
import path from "path";

function getOpenRouterCacheDir(): string {
  const dataDir = process.env.DATA_DIR || path.join(process.cwd(), "data");
  return path.join(dataDir, "cache");
}

function normalizeUniqueIds(entries: readonly unknown[]): string[] {
  const out = new Set<string>();
  for (const entry of entries) {
    if (typeof entry !== "string") continue;
    const trimmed = entry.trim();
    if (trimmed) out.add(trimmed);
  }
  return [...out];
}

/**
 * Pure read-only synchronous reader for the disk-cached OpenRouter catalog IDs.
 * Never creates directories, never modifies disk timestamps, and never fetches.
 */
export function readCachedOpenRouterCatalogModelIdsSync(): string[] {
  const filePath = path.join(getOpenRouterCacheDir(), "openrouter-catalog.json");
  try {
    if (!fs.existsSync(filePath)) return [];
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw) as { data?: unknown };
    if (!Array.isArray(parsed?.data)) return [];
    return parsed.data.flatMap((entry) => {
      const id = entry && typeof entry === "object" ? (entry as { id?: unknown }).id : undefined;
      return typeof id === "string" && id.trim().length > 0 ? [id.trim()] : [];
    });
  } catch {
    return [];
  }
}

export function getOpenRouterPendingSeenFilePath(): string {
  return path.join(getOpenRouterCacheDir(), "openrouter-pending-seen.json");
}

/**
 * Pure read-only synchronous reader for OpenRouter model IDs whose pre-opt-in
 * `seenDiscoveredModels` SQLite write failed and must survive cache replacement.
 */
export function readPendingOpenRouterSeenModelIdsSync(): string[] {
  const filePath = getOpenRouterPendingSeenFilePath();
  try {
    if (!fs.existsSync(filePath)) return [];
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? normalizeUniqueIds(parsed) : [];
  } catch {
    return [];
  }
}

/**
 * Merge and atomically persist pending pre-opt-in OpenRouter seen model IDs
 * so outgoing IDs survive `openrouter-catalog.json` overwrites until SQLite
 * catches up or opt-in promotes them into the baseline.
 */
export function writePendingOpenRouterSeenModelIdsSync(ids: readonly string[]): void {
  const merged = normalizeUniqueIds([...readPendingOpenRouterSeenModelIdsSync(), ...ids]);
  if (merged.length === 0) return;
  const filePath = getOpenRouterPendingSeenFilePath();
  const dir = path.dirname(filePath);
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  try {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.writeFileSync(tmpPath, JSON.stringify(merged), "utf8");
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // Ignore temp cleanup failure
    }
    console.warn("[OpenRouterCatalog] Failed to persist pending seen IDs:", err);
  }
}

/** Best-effort removal of pending pre-opt-in seen IDs after SQLite commit. */
export function clearPendingOpenRouterSeenModelIdsSync(): void {
  try {
    fs.rmSync(getOpenRouterPendingSeenFilePath(), { force: true });
  } catch {
    // Ignore cleanup failure
  }
}
