/**
 * openrouterCatalog.ts — Feature 09
 * Catálogo OpenRouter com cache persistente em arquivo JSON local.
 *
 * - TTL configurável via env OPENROUTER_CATALOG_TTL_MS (default: 24h)
 * - Fallback stale-if-error: retorna último snapshot válido se fetch falhar
 * - Atualização oportunista em background (não bloqueia o caller)
 */

import fs from "fs";
import path from "path";
import { invalidateModelCatalogCache } from "@/lib/db/readCache";
import {
  commitOpenRouterRefreshVisibilityPolicySync,
  isOpenRouterDefaultHiddenSettingEnabledSync,
  reconcileOpenRouterDiskCacheVisibilitySync,
  recordOpenRouterSeenHistorySync,
} from "@/lib/db/models/openrouterBaseline";
import { builtInCatalogModelIds } from "@/lib/providerModels/defaultHiddenModels";
import {
  clearPendingOpenRouterSeenModelIdsSync,
  readCachedOpenRouterCatalogModelIdsSync,
  readPendingOpenRouterSeenModelIdsSync,
  writePendingOpenRouterSeenModelIdsSync,
} from "./openrouterCatalogCacheReader";

export { readCachedOpenRouterCatalogModelIdsSync };

const OPENROUTER_API_URL = "https://openrouter.ai/api/v1/models";
const OPENROUTER_DECISIONS_API_URL = `${OPENROUTER_API_URL}?output_modalities=decisions`;
const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours

function getTTL(): number {
  const env = process.env.OPENROUTER_CATALOG_TTL_MS;
  return env ? parseInt(env, 10) : DEFAULT_TTL_MS;
}

function getCacheFilePath(): string {
  const dataDir = process.env.DATA_DIR || path.join(process.cwd(), "data");
  const cacheDir = path.join(dataDir, "cache");
  if (!fs.existsSync(cacheDir)) {
    fs.mkdirSync(cacheDir, { recursive: true });
  }
  return path.join(cacheDir, "openrouter-catalog.json");
}

interface CatalogEntry {
  id: string;
  name?: string;
  description?: string;
  context_length?: number;
  pricing?: {
    prompt?: string;
    completion?: string;
    image?: string;
    request?: string;
  };
  top_provider?: {
    max_completion_tokens?: number;
    is_moderated?: boolean;
  };
  architecture?: {
    modality?: string;
    input_modalities?: string[];
    output_modalities?: string[];
    tokenizer?: string;
    instruct_type?: string;
  };
  supported_parameters?: string[];
  created?: number;
}

interface CacheFile {
  fetchedAt: string;
  data: CatalogEntry[];
}

function normalizeCatalogEntries(data: unknown): CatalogEntry[] {
  if (!Array.isArray(data)) return [];
  const out: CatalogEntry[] = [];
  const seenIds = new Set<string>();
  for (const entry of data) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const rawId = (entry as { id?: unknown }).id;
    if (typeof rawId !== "string") continue;
    const trimmedId = rawId.trim();
    if (!trimmedId || seenIds.has(trimmedId)) continue;
    seenIds.add(trimmedId);
    out.push(
      trimmedId === rawId
        ? (entry as CatalogEntry)
        : ({ ...(entry as CatalogEntry), id: trimmedId } satisfies CatalogEntry)
    );
  }
  return out;
}

/** Read cached catalog from disk. Returns null if not found or unparseable. */
function readCache(): CacheFile | null {
  const filePath = getCacheFilePath();
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw) as Partial<CacheFile> | null;
    if (!parsed || typeof parsed !== "object" || typeof parsed.fetchedAt !== "string") {
      return null;
    }
    return {
      fetchedAt: parsed.fetchedAt,
      data: normalizeCatalogEntries(parsed.data),
    };
  } catch {
    return null;
  }
}

function extractCatalogEntryIds(data: CatalogEntry[]): string[] {
  return normalizeCatalogEntries(data).map((entry) => entry.id);
}

/** Write catalog to disk cache atomically (temp file + rename). */
function writeCache(data: CatalogEntry[]): void {
  const filePath = getCacheFilePath();
  const cache: CacheFile = {
    fetchedAt: new Date().toISOString(),
    data: normalizeCatalogEntries(data),
  };
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(cache, null, 2), "utf8");
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // Ignore temp cleanup failure
    }
    console.warn("[OpenRouterCatalog] Failed to write cache:", err);
  }
}

/**
 * Commit OpenRouter default-hidden visibility BEFORE atomically overwriting
 * `openrouter-catalog.json`. When `providerDefaultHiddenModels.openrouter` is
 * disabled (default), only append unseen IDs to `seenDiscoveredModels` (zero
 * visibility flags, zero baseline marker, zero `getModelCatalogCacheVersion()`
 * bump) so pre-opt-in models remain recognized if opt-in is enabled later.
 */
function writeCacheWithDefaultHiddenPolicy(data: CatalogEntry[]): void {
  const normalized = normalizeCatalogEntries(data);
  const freshIds = extractCatalogEntryIds(normalized);
  if (!isOpenRouterDefaultHiddenSettingEnabledSync()) {
    const pendingIds = readPendingOpenRouterSeenModelIdsSync();
    let priorIds: string[] = [];
    try {
      priorIds = readCachedOpenRouterCatalogModelIdsSync();
    } catch {
      // Ignore unreadable prior cache
    }
    const allSeenIds = [...pendingIds, ...priorIds, ...freshIds];
    try {
      recordOpenRouterSeenHistorySync(allSeenIds);
      clearPendingOpenRouterSeenModelIdsSync();
    } catch (err) {
      console.warn("[OpenRouterCatalog] Failed to record pre-opt-in seen history:", err);
      writePendingOpenRouterSeenModelIdsSync(allSeenIds);
    }
    writeCache(normalized);
    return;
  }

  commitOpenRouterRefreshVisibilityPolicySync(freshIds, builtInCatalogModelIds("openrouter"));
  writeCache(normalized);
}

/**
 * Reconcile a fresh or stale disk-cache hit against SQLite visibility when
 * `providerDefaultHiddenModels.openrouter` is enabled. When disabled, record
 * unseen cached IDs into `seenDiscoveredModels` best-effort so pre-opt-in
 * history survives cache replacements without blocking valid disk-cache hits.
 * When enabled, returns false on failure so the caller fails closed.
 */
function reconcileCacheHitForDefaultHidden(data: CatalogEntry[]): boolean {
  const cachedIds = extractCatalogEntryIds(data);
  let enabled: boolean;
  try {
    enabled = isOpenRouterDefaultHiddenSettingEnabledSync();
  } catch (err) {
    console.warn("[OpenRouterCatalog] Failed to read default-hidden setting:", err);
    return false;
  }
  if (!enabled) {
    const pendingIds = readPendingOpenRouterSeenModelIdsSync();
    const allIds = pendingIds.length > 0 ? [...pendingIds, ...cachedIds] : cachedIds;
    try {
      recordOpenRouterSeenHistorySync(allIds);
      if (pendingIds.length > 0) clearPendingOpenRouterSeenModelIdsSync();
    } catch (err) {
      console.warn("[OpenRouterCatalog] Failed to record pre-opt-in seen history:", err);
      writePendingOpenRouterSeenModelIdsSync(allIds);
    }
    return true;
  }
  try {
    reconcileOpenRouterDiskCacheVisibilitySync(cachedIds, builtInCatalogModelIds("openrouter"));
    return true;
  } catch (err) {
    console.warn("[OpenRouterCatalog] Failed to reconcile cached visibility:", err);
    return false;
  }
}

/**
 * Fetch fresh catalog from OpenRouter API.
 *
 * OpenRouter's default listing hides decisions models (System One: TypeSafe Jev,
 * Inception Mercury Decide, ...); they are only listed with `output_modalities=decisions`
 * (#21302). Both lists are fetched together and share this cache so /v1/systemone/models
 * can advertise them. A failed decisions listing keeps the default catalog; the default
 * listing wins on a duplicate id.
 */
async function fetchFromAPI(): Promise<CatalogEntry[]> {
  const [models, decisions] = await Promise.all([
    fetchList(OPENROUTER_API_URL),
    fetchList(OPENROUTER_DECISIONS_API_URL).catch((err) => {
      console.warn(
        "[OpenRouterCatalog] Decisions listing failed, keeping the default catalog:",
        err
      );
      return [] as CatalogEntry[];
    }),
  ]);
  return normalizeCatalogEntries([...models, ...decisions]);
}

async function fetchList(url: string): Promise<CatalogEntry[]> {
  const res = await fetch(url, {
    headers: {
      "User-Agent": "OmniRoute/2.0",
      Accept: "application/json",
    },
    signal: AbortSignal.timeout(15_000),
  });

  if (!res.ok) {
    throw new Error(`OpenRouter API returned ${res.status}: ${res.statusText}`);
  }

  const json = (await res.json()) as { data?: unknown };
  return normalizeCatalogEntries(json.data);
}

/**
 * Get OpenRouter model catalog.
 *
 * Returns { data, stale, cachedAt } where:
 * - data: list of models
 * - stale: true if data is from a stale cache (fetch failed)
 * - cachedAt: ISO string of when the data was cached (null if fresh fetch)
 */
export async function getOpenRouterCatalog(): Promise<{
  data: CatalogEntry[];
  stale: boolean;
  cachedAt: string | null;
  fromCache: boolean;
}> {
  const ttl = getTTL();
  const cache = readCache();
  const now = Date.now();

  // Return cached data if still within TTL
  if (cache && cache.fetchedAt) {
    const age = now - new Date(cache.fetchedAt).getTime();
    if (age < ttl) {
      if (!reconcileCacheHitForDefaultHidden(cache.data)) {
        return { data: [], stale: true, cachedAt: null, fromCache: false };
      }
      return {
        data: cache.data,
        stale: false,
        cachedAt: cache.fetchedAt,
        fromCache: true,
      };
    }
  }

  // Cache expired or missing — attempt fresh fetch
  try {
    const data = await fetchFromAPI();
    writeCacheWithDefaultHiddenPolicy(data);
    return { data, stale: false, cachedAt: null, fromCache: false };
  } catch (err) {
    console.warn("[OpenRouterCatalog] Fetch failed, using stale cache:", err);

    // Stale-if-error: return old cache if available
    if (cache) {
      if (!reconcileCacheHitForDefaultHidden(cache.data)) {
        return { data: [], stale: true, cachedAt: null, fromCache: false };
      }
      return {
        data: cache.data,
        stale: true,
        cachedAt: cache.fetchedAt,
        fromCache: true,
      };
    }

    // No cache at all — return empty with error signal
    return { data: [], stale: true, cachedAt: null, fromCache: false };
  }
}

/**
 * Force-refresh the catalog cache (ignores TTL).
 * Used by admin endpoints and manual refresh actions.
 */
export async function refreshOpenRouterCatalog(): Promise<{
  data: CatalogEntry[];
  ok: boolean;
  error?: string;
}> {
  try {
    const data = await fetchFromAPI();
    writeCacheWithDefaultHiddenPolicy(data);
    invalidateModelCatalogCache();
    return { data, ok: true };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    return { data: [], ok: false, error };
  }
}
