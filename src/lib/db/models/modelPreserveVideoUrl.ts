/**
 * modelPreserveVideoUrl.ts — preserveVideoUrl resolver for model-compat overrides.
 *
 * Extracted from models.ts to avoid growing the frozen file-size baseline.
 * Follows the same pattern as getModelPreserveOpenAIDeveloperRole.
 */

import { getDbInstance } from "../core";
import {
  type CompatByProtocolMap,
  isCompatProtocolKey,
  resolveModelCompatFlagAcrossKeys,
} from "./compat";
import { getProviderStorageKeysRequestedFirst } from "@/shared/utils/providerStorageKeys";

/** The model-compat override key for the preserveVideoUrl flag. */
const KEY = "preserveVideoUrl";

function getLegacyKeyedCompatRow(
  providerId: string,
  modelId: string
): Record<string, unknown> | undefined {
  const db = getDbInstance();
  const row = db
    .prepare("SELECT value FROM key_value WHERE namespace = 'modelCompatOverrides' AND key = ?")
    .get(`${providerId}::${modelId}`);
  if (!row) return undefined;
  try {
    const v = JSON.parse((row as { value: string }).value);
    return typeof v === "object" && v !== null ? (v as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Get the explicit preserve-video-url preference for a provider/model.
 * `undefined` = unset → fall back to moonshot/kimi hardcoded behavior (caller decides).
 * `true` = keep video_url content parts in the translated request.
 * Per-protocol overrides live under `compatByProtocol[sourceFormat]`.
 */
export function getModelPreserveVideoUrl(
  providerId: string,
  modelId: string,
  sourceFormat?: string | null
): boolean | undefined {
  const protocol = sourceFormat && isCompatProtocolKey(sourceFormat) ? sourceFormat : null;
  for (const key of getProviderStorageKeysRequestedFirst(providerId)) {
    const m = getLegacyKeyedCompatRow(key, modelId);
    if (!m) continue;
    if (protocol) {
      const pc = (m.compatByProtocol as CompatByProtocolMap | undefined)?.[protocol];
      if (pc && Object.prototype.hasOwnProperty.call(pc, KEY)) {
        return Boolean(pc[KEY]);
      }
    }
    if (Object.prototype.hasOwnProperty.call(m, KEY)) {
      return Boolean(m[KEY]);
    }
  }
  return resolveModelCompatFlagAcrossKeys(providerId, modelId, sourceFormat, KEY);
}
