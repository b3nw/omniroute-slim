import { NextResponse } from "next/server";
import { validateBody, isValidationFailure } from "@/shared/validation/helpers";
import {
  oauthDeviceCompleteSchema,
  oauthRemoteCodeCompleteSchema,
} from "@/shared/validation/schemas";
import {
  MAX_REMOTE_CONNECT_BODY_BYTES,
  RequestBodyTooLargeError,
  readRequestBodyWithLimit,
} from "@/shared/middleware/bodySizeGuard";
import {
  checkRemoteConnectTicketAndRateLimit,
  completeClaudeRemoteConnect,
  completeCodexRemoteConnect,
  handleRemoteConnectGet,
} from "@/lib/oauth/remoteConnectHandler";

/**
 * Public, ticket-gated remote OAuth completion endpoint (NOT behind dashboard auth).
 *
 * Reached by a third party who opened a shared `/connect/{provider}/{token}` link.
 * Enforces per-token rate limiting BEFORE claiming the single-use ticket.
 */
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ provider: string; token: string }> }
) {
  const { provider, token } = await params;
  return handleRemoteConnectGet(provider, token);
}

export async function POST(
  request: Request,
  { params }: { params: Promise<{ provider: string; token: string }> }
) {
  const { provider, token } = await params;

  const gated = checkRemoteConnectTicketAndRateLimit(provider, token);
  if (gated) return gated;

  let rawBody: unknown;
  try {
    rawBody = JSON.parse(
      new TextDecoder().decode(
        await readRequestBodyWithLimit(request, MAX_REMOTE_CONNECT_BODY_BYTES)
      )
    );
  } catch (error) {
    if (error instanceof RequestBodyTooLargeError) {
      return NextResponse.json(
        { success: false, error: "Request body too large" },
        { status: 413 }
      );
    }
    return NextResponse.json({ success: false, error: "Invalid JSON body" }, { status: 400 });
  }

  if (provider === "codex") {
    const validation = validateBody(oauthDeviceCompleteSchema, rawBody);
    if (isValidationFailure(validation)) {
      return NextResponse.json({ error: validation.error }, { status: 400 });
    }
    return completeCodexRemoteConnect(token, validation.data);
  }

  const validation = validateBody(oauthRemoteCodeCompleteSchema, rawBody);
  if (isValidationFailure(validation)) {
    return NextResponse.json({ error: validation.error }, { status: 400 });
  }
  return completeClaudeRemoteConnect(token, validation.data);
}
