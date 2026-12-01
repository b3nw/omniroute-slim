/**
 * GET /v1/systemone/models and GET /v1/decisions — the decision-model catalog (#18838, #20079).
 *
 * One list for the decision wire formats, each row naming its own `api_format`:
 *   - `systemone`: the rows /v1/systemone serves (TypeSafe, OpenRouter decisions);
 *   - `decisions`: native OpenAI Decisions models (`openai/gpt-6-luna`) present in the
 *     caller's catalog, served by POST /v1/decisions;
 *   - `gemini-decisions`: native Gemini Decisions (`gemini/gemini-decision-1`), served by the
 *     same POST route.
 *
 * Rows come from the caller's authorized unified catalog plus the decision models projected
 * from active connections (decisionModelProjection.ts: Google's model sync never lists
 * `gemini-decision-1`), each kept only when an active connection inside the key's connection
 * scope (allowedConnections ∩ quota pools) serves it. This route reads no credential and
 * calls no upstream. `limit` /
 * `after` page the final, deduplicated list; a degraded catalog is reported as `partial`, or
 * 503 `unavailable` when nothing survives. GET /v1/decisions lists only the native rows.
 */
import { buildErrorBody } from "@omniroute/open-sse/utils/error.ts";
import {
  projectOpenAiDecisionRows,
  resolveOpenAiDecisionModel,
} from "@omniroute/open-sse/services/decision/native/openaiDecisions.ts";
import { isGeminiDecisionModelId } from "@omniroute/open-sse/config/decisionsProviders.ts";
import { getUnifiedModelsResponse } from "@/app/api/v1/models/catalog";
import { applyCatalogPage, parseCatalogPage } from "@/app/api/v1/models/catalogPagination";
import { enforceApiKeyPolicy } from "@/shared/utils/apiKeyPolicy";
import { isSystemOneCatalogModel } from "@/app/api/v1/_shared/systemOneRoute";
import {
  filterDecisionRowsToScope,
  getProjectedDecisionRows,
} from "@/app/api/v1/_shared/decisionModelProjection";
import {
  DECISION_ENDPOINT_POLICY,
  resolveDecisionCatalogScope,
} from "@/app/api/v1/_shared/decisionAccess";
import { GEMINI_DECISION_PUBLIC_MODEL } from "@/shared/validation/schemas/geminiDecisions";

type CatalogRow = Record<string, unknown>;

export type DecisionCatalogStatus = "complete" | "partial" | "unavailable";

const GEMINI_DECISION_ROW: CatalogRow = {
  id: GEMINI_DECISION_PUBLIC_MODEL,
  object: "model",
  owned_by: "gemini",
  type: "decisions",
  api_format: "gemini-decisions",
  supported_endpoints: ["decisions"],
  capabilities: { decision: true },
  pricing: null,
};

function isGeminiDecisionRow(row: CatalogRow): boolean {
  return row.owned_by === "gemini" && isGeminiDecisionModelId(String(row.root ?? row.id ?? ""));
}

function isNativeDecisionRow(row: CatalogRow): boolean {
  if (isGeminiDecisionRow(row)) return true;
  return row.owned_by === "openai" && resolveOpenAiDecisionModel(row.root ?? row.id) !== null;
}

function isNativeApiFormat(row: CatalogRow): boolean {
  return row.api_format === "decisions" || row.api_format === "gemini-decisions";
}

/** Projected rows (active connections) keep their own `api_format`; catalog rows win on id. */
function mergeProjectedRows(
  merged: Map<string, CatalogRow>,
  projected: readonly CatalogRow[],
  nativeOnly: boolean
): void {
  for (const row of projected) {
    if (typeof row.id !== "string" || merged.has(row.id)) continue;
    if (nativeOnly && !isNativeApiFormat(row)) continue;
    merged.set(row.id, row);
  }
}

/** Native formats stay distinct even though both use /v1/decisions; sorted by id. */
export function buildDecisionCatalogRows(
  rows: readonly CatalogRow[],
  nativeOnly = false,
  projected: readonly CatalogRow[] = []
): CatalogRow[] {
  const merged = new Map<string, CatalogRow>();
  for (const row of nativeOnly ? [] : rows) {
    if (typeof row.id !== "string" || isNativeDecisionRow(row)) continue;
    if (isSystemOneCatalogModel(row)) merged.set(row.id, { ...row, api_format: "systemone" });
  }
  for (const row of projectOpenAiDecisionRows(rows)) merged.set(row.id as string, row);
  if (rows.some(isGeminiDecisionRow)) merged.set(GEMINI_DECISION_PUBLIC_MODEL, GEMINI_DECISION_ROW);
  mergeProjectedRows(merged, projected, nativeOnly);
  return [...merged.values()].sort((a, b) => String(a.id).localeCompare(String(b.id)));
}

/** The unified catalog without the client's paging: paging applies to the final list. */
function unpagedCatalogRequest(request: Request): Request {
  const url = new URL(request.url);
  url.searchParams.delete("limit");
  url.searchParams.delete("after");
  return new Request(url, { method: "GET", headers: request.headers });
}

function catalogWasDegraded(response: Response): boolean {
  const marker = response.headers.get("x-omniroute-catalog") || "";
  return (
    ["last-good", "stale", "build-timeout"].includes(marker) ||
    response.headers.get("X-OmniRoute-Catalog-Status") === "partial"
  );
}

function catalogStatus(rows: CatalogRow[], degraded: boolean): DecisionCatalogStatus {
  if (!degraded) return "complete";
  return rows.length === 0 ? "unavailable" : "partial";
}

export function decisionCatalogResponse(
  request: Request,
  rows: CatalogRow[],
  degraded: boolean
): Response {
  const status = catalogStatus(rows, degraded);
  const page = parseCatalogPage(request);
  const paged = applyCatalogPage(rows, page);
  const paging =
    page.limit !== null || page.after
      ? { has_more: paged.hasMore, ...(paged.lastId ? { last_id: paged.lastId } : {}) }
      : {};
  const body =
    status === "unavailable"
      ? { object: "list", data: [], ...buildErrorBody(503, "Decision model catalog unavailable") }
      : { object: "list", data: paged.models, ...paging };
  return Response.json(body, {
    status: status === "unavailable" ? 503 : 200,
    headers: { "Cache-Control": "no-store", "X-OmniRoute-Catalog-Status": status },
  });
}

export async function getDecisionCatalog(request: Request, nativeOnly = false): Promise<Response> {
  const policy = await enforceApiKeyPolicy(request, null, DECISION_ENDPOINT_POLICY);
  if (policy.rejection) return policy.rejection;
  const scope = await resolveDecisionCatalogScope(policy.apiKeyInfo);
  if (scope.rejection) return scope.rejection;

  const catalog = await getUnifiedModelsResponse(unpagedCatalogRequest(request));
  // An auth or validation answer from the catalog is the caller's answer too.
  if (!catalog.ok && catalog.status < 500) return catalog;
  const projected = await getProjectedDecisionRows(policy.apiKey, policy.apiKeyInfo);
  // Every row, unified or projected, must be servable inside the key's connection scope.
  const allowed = scope.allowedConnections;
  const inScope = (rows: CatalogRow[]) => filterDecisionRowsToScope(rows, allowed);
  if (!catalog.ok) {
    return decisionCatalogResponse(
      request,
      await inScope(buildDecisionCatalogRows([], nativeOnly, projected)),
      true
    );
  }

  const payload = (await catalog.json()) as { data?: unknown };
  const rows = Array.isArray(payload.data) ? (payload.data as CatalogRow[]) : [];
  return decisionCatalogResponse(
    request,
    await inScope(buildDecisionCatalogRows(rows, nativeOnly, projected)),
    catalogWasDegraded(catalog)
  );
}
