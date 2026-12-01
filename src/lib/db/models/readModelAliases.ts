/** db/models/readModelAliases.ts — synchronous read helper for modelAliases (breaks compat <-> aliases cycle). */

import { getDbInstance } from "../core";
import { getKeyValue } from "./shared";

export function readModelAliasesSync(): Record<string, unknown> {
  const db = getDbInstance();
  const rows = db
    .prepare("SELECT key, value FROM key_value WHERE namespace = 'modelAliases'")
    .all();
  const result: Record<string, unknown> = {};
  for (const row of rows) {
    const { key, value } = getKeyValue(row);
    if (!key || value === null) continue;
    try {
      result[key] = JSON.parse(value);
    } catch {
      // Skip malformed alias rows rather than aborting callers or sync transactions.
    }
  }
  return result;
}
