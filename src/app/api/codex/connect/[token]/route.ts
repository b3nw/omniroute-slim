import { NextResponse } from "next/server";
import { validateBody, isValidationFailure } from "@/shared/validation/helpers";
import { oauthDeviceCompleteSchema } from "@/shared/validation/schemas";
import {
  MAX_REMOTE_CONNECT_BODY_BYTES,
  RequestBodyTooLargeError,
  readRequestBodyWithLimit,
} from "@/shared/middleware/bodySizeGuard";
import {
  checkRemoteConnectTicketAndRateLimit,
  completeCodexRemoteConnect,
  handleRemoteConnectGet,
} from "@/lib/oauth/remoteConnectHandler";

/**
 * Legacy public Codex device-flow completion endpoint (NOT behind dashboard auth).
 * Delegates to the shared remote connect handler used by `/api/connect/[provider]/[token]`.
 */
const PROVIDER = "codex";

export async function GET(_request: Request, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  return handleRemoteConnectGet(PROVIDER, token);
}

export async function POST(request: Request, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;

  const gated = checkRemoteConnectTicketAndRateLimit(PROVIDER, token);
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

  const validation = validateBody(oauthDeviceCompleteSchema, rawBody);
  if (isValidationFailure(validation)) {
    return NextResponse.json({ error: validation.error }, { status: 400 });
  }

  return completeCodexRemoteConnect(token, validation.data);
}
