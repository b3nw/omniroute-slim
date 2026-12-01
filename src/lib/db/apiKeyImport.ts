import { createHash, randomUUID } from "node:crypto";
import { importKeySchema, type ImportKeyInput } from "@/shared/validation/schemas/keyImport";
import { ALL_COMBOS_ACCESS_RULE } from "@/shared/constants/comboAccess";
import { normalizeSelfServiceScopesForCreate } from "@/shared/constants/selfServiceScopes";
import { resolveSelfLoopBearer } from "@/shared/middleware/chatAdmissionIdentity";
import { timingSafeCompare } from "@/shared/utils/timingSafeCompare";
import { getDbInstance } from "./core";
import { clearApiKeyCaches, RETIRED_API_KEY_IDS_NAMESPACE } from "./apiKeys";
import { ensureApiKeyFallbackColumns } from "./apiKeyColumnFallbacks";
import { normalizeApiKeyPermissionsUpdate } from "./apiKeys/permissionsUpdate";
import { parseNullablePositiveNumber } from "./apiKeyUsageLimitFields";
import { hasColumn, hasTable } from "./schemaColumns";
import { setNoLog } from "./noLog";
import { backupDbFile } from "./backup";

const CORE_HISTORICAL_KEY_QUERIES = [
  "SELECT 1 FROM usage_history WHERE api_key_id = ? LIMIT 1",
  "SELECT 1 FROM call_logs WHERE api_key_id = ? LIMIT 1",
  "SELECT 1 FROM domain_budgets WHERE api_key_id = ? LIMIT 1",
  "SELECT 1 FROM domain_budget_reset_logs WHERE api_key_id = ? LIMIT 1",
  "SELECT 1 FROM domain_cost_history WHERE api_key_id = ? LIMIT 1",
] as const;

// Migrated or lazily-created tables keyed by an API key ID. Guard both table and column
// presence so older/minimal SQLite schemas never fail with SQL errors.
// Note: api_key_token_counters and api_key_token_limit_reset_logs key on limit_id
// referencing api_key_token_limits(id), which is already checked via api_key_id below.
const OPTIONAL_HISTORICAL_KEY_QUERIES = [
  ["files", "api_key_id", "SELECT 1 FROM files WHERE api_key_id = ? LIMIT 1"],
  ["batches", "api_key_id", "SELECT 1 FROM batches WHERE api_key_id = ? LIMIT 1"],
  [
    "quota_consumption",
    "api_key_id",
    "SELECT 1 FROM quota_consumption WHERE api_key_id = ? LIMIT 1",
  ],
  [
    "api_key_token_limits",
    "api_key_id",
    "SELECT 1 FROM api_key_token_limits WHERE api_key_id = ? LIMIT 1",
  ],
  [
    "quota_allocations",
    "api_key_id",
    "SELECT 1 FROM quota_allocations WHERE api_key_id = ? LIMIT 1",
  ],
  [
    "quota_allocation_model_caps",
    "api_key_id",
    "SELECT 1 FROM quota_allocation_model_caps WHERE api_key_id = ? LIMIT 1",
  ],
  [
    "exclusive_connection_leases",
    "api_key_id",
    "SELECT 1 FROM exclusive_connection_leases WHERE api_key_id = ? LIMIT 1",
  ],
  [
    "auto_candidate_overrides",
    "api_key_id",
    "SELECT 1 FROM auto_candidate_overrides WHERE api_key_id = ? LIMIT 1",
  ],
  [
    "api_key_context_sources",
    "api_key_id",
    "SELECT 1 FROM api_key_context_sources WHERE api_key_id = ? LIMIT 1",
  ],
  ["sync_tokens", "sync_api_key_id", "SELECT 1 FROM sync_tokens WHERE sync_api_key_id = ? LIMIT 1"],
  [
    "agentic_conversations",
    "api_key_id",
    "SELECT 1 FROM agentic_conversations WHERE api_key_id = ? LIMIT 1",
  ],
  ["key_group_members", "key_id", "SELECT 1 FROM key_group_members WHERE key_id = ? LIMIT 1"],
  [
    "reasoning_routing_rules",
    "api_key_id",
    "SELECT 1 FROM reasoning_routing_rules WHERE api_key_id = ? LIMIT 1",
  ],
  ["mcp_tool_audit", "api_key_id", "SELECT 1 FROM mcp_tool_audit WHERE api_key_id = ? LIMIT 1"],
] as const;

function hasRetiredOrHistoricalKeyIdentity(
  db: ReturnType<typeof getDbInstance>,
  id: string
): boolean {
  const retired = db
    .prepare("SELECT 1 FROM key_value WHERE namespace = ? AND key = ? LIMIT 1")
    .get(RETIRED_API_KEY_IDS_NAMESPACE, id);
  if (retired) return true;
  for (const query of CORE_HISTORICAL_KEY_QUERIES) {
    if (db.prepare(query).get(id)) return true;
  }
  for (const [table, column, query] of OPTIONAL_HISTORICAL_KEY_QUERIES) {
    if (hasTable(db, table) && hasColumn(db, table, column) && db.prepare(query).get(id)) {
      return true;
    }
  }
  return false;
}

export class ApiKeyImportConflictError extends Error {
  readonly code = "API_KEY_IMPORT_CONFLICT";
  constructor() {
    super("API key import conflicts with an existing credential");
  }
}

interface IdentityRow {
  id: string;
  key_hash: string | null;
  key: string;
}

/** Same SHA-256 lookup hash createApiKey stores (high-entropy tokens, not passwords). */
function hashImportedKey(key: string): string {
  return createHash("sha256").update(key).digest("hex"); // nosemgrep: insufficient-password-hash
}

/** No legacy backfill here: even an idempotent retry must leave stored rows untouched. */
function matchesKey(row: IdentityRow, key: string, hash: string): boolean {
  if (row.key_hash) return row.key_hash === hash;
  return timingSafeCompare(row.key, key);
}

/**
 * Import is insert-only. The IMMEDIATE lock covers identity checks and the complete policy
 * insert, including permission overrides; updateApiKeyPermissions is async and must NOT be
 * called from here. Never await inside this critical section or expose a half-configured row.
 */
export function importApiKey(input: ImportKeyInput, machineId: string) {
  const data = importKeySchema.parse(input);
  if (!machineId) throw new Error("machineId is required");
  // Env keys and the self-loop bearer authenticate outside row policy; never shadow them.
  const reserved = [
    process.env.OMNIROUTE_API_KEY,
    process.env.ROUTER_API_KEY,
    resolveSelfLoopBearer(),
  ];
  if (reserved.some((key) => key && timingSafeCompare(data.key, key.trim()))) {
    throw new ApiKeyImportConflictError();
  }
  const db = getDbInstance();
  const hash = hashImportedKey(data.key);
  const id = data.id ?? randomUUID();
  const scopes = normalizeSelfServiceScopesForCreate(data.scopes);
  const access = normalizeApiKeyPermissionsUpdate({
    modelAccessMode: data.modelAccessMode,
    allowedModels: data.allowedModels,
  });
  let created = false;
  db.immediate(() => {
    // Serialize first-use fallback DDL too: cold processes may lack the same column.
    ensureApiKeyFallbackColumns(db);
    const existing = db.prepare("SELECT id, key_hash, key FROM api_keys WHERE id = ?").get(id) as
      IdentityRow | undefined;
    if (existing) {
      if (!data.id || !matchesKey(existing, data.key, hash)) throw new ApiKeyImportConflictError();
      return;
    }
    // Retired key IDs and IDs owning historical or key-scoped records cannot be reused.
    if (hasRetiredOrHistoricalKeyIdentity(db, id)) {
      throw new ApiKeyImportConflictError();
    }
    // key_hash is intentionally NOT UNIQUE; the plaintext match also covers legacy hashless rows.
    const duplicate = db
      .prepare("SELECT id FROM api_keys WHERE key = ? OR key_hash = ? LIMIT 1")
      .get(data.key, hash);
    if (duplicate) throw new ApiKeyImportConflictError();
    db.prepare(
      `INSERT INTO api_keys (
      id, name, key, machine_id, created_at, key_hash, key_prefix, scopes,
      model_access_mode, allowed_models, allowed_combos, allowed_connections, expires_at,
      no_log, allow_usage_command, usage_limit_enabled, daily_usage_limit_usd,
      weekly_usage_limit_usd, chaos_mode_enabled
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      id,
      data.name,
      data.key,
      machineId,
      new Date().toISOString(),
      hash,
      data.key.slice(0, 12),
      JSON.stringify(scopes),
      access.modelAccessMode ?? "all",
      JSON.stringify(access.allowedModels ?? []),
      JSON.stringify(data.allowedCombos ?? [ALL_COMBOS_ACCESS_RULE]),
      JSON.stringify(data.allowedConnections ?? []),
      data.expiresAt ?? null,
      data.noLog === true ? 1 : 0,
      data.allowUsageCommand === true ? 1 : 0,
      data.usageLimitEnabled === true ? 1 : 0,
      parseNullablePositiveNumber(data.dailyUsageLimitUsd),
      parseNullablePositiveNumber(data.weeklyUsageLimitUsd),
      data.chaosModeEnabled === true ? 1 : 0
    );
    created = true;
  });
  if (created) {
    setNoLog(id, data.noLog === true);
    clearApiKeyCaches();
    backupDbFile("pre-write");
  }
  return { id, created };
}
