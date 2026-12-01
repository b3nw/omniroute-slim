/**
 * Chat executor resolution with a client-error contract (#39, mirrors upstream #17858).
 *
 * `getExecutor()` refuses chat-unsupported providers (decisions-only TypeSafe, search
 * providers, cloud agents) by throwing an Error carrying `status = 400`. Without a catch the
 * throw unwinds through chatCore → chat dispatch → the route as an unhandled HTTP 500. This
 * helper turns that refusal into the standard 400 error result; any other failure still
 * propagates unchanged.
 */
import { createErrorResult } from "../../utils/error.ts";

type ChatExecutorRejection = ReturnType<typeof createErrorResult>;

function clientRejectionMessage(error: unknown): string | null {
  const status = (error as { status?: unknown } | null)?.status;
  if (status !== 400 || !(error instanceof Error)) return null;
  return error.message || "Provider does not support chat completions";
}

/** Flat shape (not a discriminated union): open-sse's non-strict tsconfig cannot narrow it. */
export async function resolveChatExecutor<T>(
  resolve: () => Promise<T>
): Promise<{ executor: T | null; rejection: ChatExecutorRejection | null }> {
  try {
    return { executor: await resolve(), rejection: null };
  } catch (error) {
    const message = clientRejectionMessage(error);
    if (message === null) throw error;
    return {
      executor: null,
      rejection: createErrorResult(400, message, null, undefined, "invalid_request_error"),
    };
  }
}
