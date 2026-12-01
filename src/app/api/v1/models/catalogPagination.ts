/**
 * OpenAI-style cursor paging (`?limit=&after=`) over an already sorted, deduplicated model
 * list. Pure: used by the decision catalog (GET /v1/systemone/models, GET /v1/decisions).
 *
 * - `limit`: positive integer page size; absent or invalid means "no paging".
 * - `after`: id of the last row of the previous page; the page starts right after it. An id
 *   that is no longer listed resumes at the first row sorting after it.
 */
export type CatalogPage = { limit: number | null; after: string | null };

type PagedRow = { id?: unknown };

export type CatalogPageResult<T> = { models: T[]; hasMore: boolean; lastId: string | null };

export function parseCatalogPage(request: Request): CatalogPage {
  const params = new URL(request.url).searchParams;
  const rawLimit = params.get("limit");
  const limit = rawLimit !== null && /^\d+$/.test(rawLimit.trim()) ? Number(rawLimit) : null;
  const after = params.get("after")?.trim() || null;
  return { limit: limit !== null && limit > 0 ? limit : null, after };
}

function startIndexAfter<T extends PagedRow>(rows: readonly T[], after: string | null): number {
  if (!after) return 0;
  const exact = rows.findIndex((row) => row.id === after);
  if (exact >= 0) return exact + 1;
  const next = rows.findIndex((row) => String(row.id).localeCompare(after) > 0);
  return next >= 0 ? next : rows.length;
}

export function applyCatalogPage<T extends PagedRow>(
  rows: readonly T[],
  page: CatalogPage
): CatalogPageResult<T> {
  const start = startIndexAfter(rows, page.after);
  const end = page.limit === null ? rows.length : Math.min(rows.length, start + page.limit);
  const models = rows.slice(start, end);
  const last = models[models.length - 1];
  return {
    models,
    hasMore: end < rows.length,
    lastId: last && typeof last.id === "string" ? last.id : null,
  };
}
