/**
 * POST /v1/decisions — native OpenAI (`openai/gpt-6-luna`) and Gemini
 * (`gemini/gemini-decision-1`) Decisions; each model retains its own wire schema and is never
 * translated to or from chat or System One. GET lists the native decision models.
 */
import { createDecisionsRouteHandlers } from "@/app/api/v1/_shared/decisionsRoute";
import { getDecisionCatalog } from "@/app/api/v1/_shared/decisionCatalog";

const handlers = createDecisionsRouteHandlers();

export const dynamic = "force-dynamic";

export const OPTIONS = handlers.OPTIONS;
export const POST = handlers.POST;
export const GET = (request: Request) => getDecisionCatalog(request, true);
