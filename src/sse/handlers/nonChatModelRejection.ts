/**
 * Pre-policy, pre-credential rejection of models the chat endpoints can never serve
 * (/v1/chat/completions, /v1/messages, /v1/responses, /v1/completions all share handleChat).
 *
 * - Image-generation models (#6457). Image-only models live in IMAGE_PROVIDERS
 *   (open-sse/config/imageRegistry.ts) and are served by /v1/images/generations.
 *   Forwarding them to a chat upstream yielded confusing raw provider 400s (e.g.
 *   HuggingFace: "not a chat model"). Models such as Codex GPT-5.5 support both chat and
 *   image generation, so an image-registry match is only image-only when the same
 *   provider/model pair is absent from the chat catalog.
 * - Typed-decision models (#39): decisions-only providers (TypeSafe Jev → /v1/systemone)
 *   and Gemini Decision 1 (→ /v1/decisions). Rejecting here keeps a request from needing
 *   an active credential just to fail later in getExecutor().
 *
 * Exact stored combo names take precedence over colliding aliases. Keep this narrower than
 * getComboForModel() so mappings and synthetic aliases retain their resolution order.
 */
import { errorResponse } from "@omniroute/open-sse/utils/error.ts";
import { HTTP_STATUS } from "@omniroute/open-sse/config/constants.ts";
import { getImageModelEntry, isImageOnlyModel } from "@omniroute/open-sse/config/imageRegistry.ts";
import { decisionsOnlyChatRejection } from "@omniroute/open-sse/config/decisionsProviders.ts";
import { getComboByName } from "@/lib/db/combos";

type ChatRejectionLog = { warn: (tag: string, message: string) => void };

function nonChatModelMessage(modelStr: string): string | null {
  const decisionsMessage = decisionsOnlyChatRejection(modelStr);
  if (decisionsMessage) return decisionsMessage;
  if (getImageModelEntry(modelStr) && isImageOnlyModel(modelStr)) {
    return `Model '${modelStr}' is an image-generation model and cannot be used on /v1/chat/completions. Use POST /v1/images/generations instead.`;
  }
  return null;
}

export async function rejectNonChatModel(
  modelStr: string,
  log: ChatRejectionLog
): Promise<Response | null> {
  const message = nonChatModelMessage(modelStr);
  if (!message || (await getComboByName(modelStr))) return null;
  log.warn("CHAT", `Rejecting non-chat model on chat endpoint: ${modelStr}`);
  return errorResponse(HTTP_STATUS.BAD_REQUEST, message);
}
