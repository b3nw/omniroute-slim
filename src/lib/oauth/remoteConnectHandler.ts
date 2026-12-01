import { NextResponse } from "next/server";
import { exchangeTokens, finalizeTokens } from "@/lib/oauth/providers";
import {
  TargetConnectionNotFoundError,
  persistOAuthConnection,
  safeEqual,
} from "@/lib/oauth/connectionPersistence";
import {
  peekDeviceFlowTicket,
  claimDeviceFlowTicket,
  completeDeviceFlowTicket,
  releaseDeviceFlowTicket,
  revokeDeviceFlowTicket,
  checkDeviceFlowCompletionRateLimit,
  isCompletionRateLimitBlocked,
} from "@/lib/oauth/deviceFlowTickets";
import { resolveProxyForProvider } from "@/models";
import { runWithProxyContextOrDirect } from "@omniroute/open-sse/utils/proxyFetch.ts";
import { syncExtensionModelsOnConnect } from "@/lib/providerModels/extensionDiscovery";
import { supportsRemoteAuthLink } from "@/shared/constants/remoteAuthLinks";
import { sanitizeErrorMessage } from "@omniroute/open-sse/utils/error";

export interface CodexRemoteCompletePayload {
  access_token: string;
  refresh_token?: string;
  id_token?: string;
  expires_in?: number;
}

export interface CodePasteRemoteCompletePayload {
  code: string;
  state?: string;
}

export function checkRemoteConnectRateLimitResponse(
  token: string,
  provider?: string
): NextResponse | null {
  const rateLimit = checkDeviceFlowCompletionRateLimit(token, provider);
  if (isCompletionRateLimitBlocked(rateLimit)) {
    return NextResponse.json(
      { success: false, error: "Too many attempts. Please try again later." },
      {
        status: 429,
        headers: { "Retry-After": String(rateLimit.retryAfterSeconds) },
      }
    );
  }
  return null;
}

/**
 * Pre-flight guard for public POST completion routes:
 * 1) verify provider capability,
 * 2) verify a live `pending` ticket exists for that exact provider BEFORE
 *    allocating any rate-limit state (prevents unauthenticated memory/CPU DoS
 *    and cross-provider budget exhaustion),
 * 3) enforce per-(provider, token) completion rate limit BEFORE parsing/claiming.
 */
export function checkRemoteConnectTicketAndRateLimit(
  provider: string,
  token: string
): NextResponse | null {
  if (!supportsRemoteAuthLink(provider)) {
    return NextResponse.json(
      { success: false, error: "This provider does not support remote auth links." },
      { status: 404 }
    );
  }

  const ticket = peekDeviceFlowTicket(token);
  if (!ticket || ticket.provider !== provider || ticket.status !== "pending") {
    return NextResponse.json(
      { success: false, error: "This link is invalid, already used, or expired." },
      { status: 410 }
    );
  }

  return checkRemoteConnectRateLimitResponse(token, provider);
}

/**
 * Shared GET handler for `/api/connect/[provider]/[token]` and
 * `/api/codex/connect/[token]`. Validates the ticket without leaking
 * server-side PKCE secrets (`codeVerifier`, `state`, `pkce`).
 */
export function handleRemoteConnectGet(provider: string, token: string): NextResponse {
  if (!supportsRemoteAuthLink(provider)) {
    return NextResponse.json(
      { valid: false, error: "This provider does not support remote auth links." },
      { status: 404 }
    );
  }

  const ticket = peekDeviceFlowTicket(token);
  if (!ticket || ticket.provider !== provider || ticket.status !== "pending") {
    return NextResponse.json(
      { valid: false, error: "This link is invalid, already used, or expired." },
      { status: 404 }
    );
  }

  return NextResponse.json({
    valid: true,
    provider: ticket.provider,
    flowKind: ticket.flowKind,
    expiresAt: new Date(ticket.expiresAt).toISOString(),
    ...(ticket.flowKind === "code_paste" && ticket.pkce ? { authUrl: ticket.pkce.authUrl } : {}),
  });
}

/**
 * Complete a Codex `browser_device` ticket with out-of-band tokens produced
 * in the visitor's browser.
 */
export async function completeCodexRemoteConnect(
  token: string,
  data: CodexRemoteCompletePayload
): Promise<NextResponse> {
  const ticket = claimDeviceFlowTicket(token, "codex");
  if (!ticket) {
    return NextResponse.json(
      { success: false, error: "This link is invalid, already used, or expired." },
      { status: 410 }
    );
  }

  try {
    const tokenData = await finalizeTokens("codex", {
      access_token: data.access_token,
      refresh_token: data.refresh_token,
      id_token: data.id_token,
      expires_in: data.expires_in,
    });

    const connection = await persistOAuthConnection("codex", tokenData, ticket.connectionId, {
      strictConnectionId: Boolean(ticket.connectionId),
    });

    void resolveProxyForProvider("codex")
      .then((proxy) => syncExtensionModelsOnConnect("codex", connection?.id, proxy))
      .catch(() => {});

    completeDeviceFlowTicket(token, {
      connectionId: connection.id,
      email: connection.email ?? null,
    });

    return NextResponse.json({
      success: true,
      connection: { id: connection.id, provider: connection.provider, email: connection.email },
    });
  } catch (err: any) {
    if (err instanceof TargetConnectionNotFoundError) {
      revokeDeviceFlowTicket(token);
      return NextResponse.json(
        { success: false, error: "The target connection no longer exists." },
        { status: 410 }
      );
    }
    releaseDeviceFlowTicket(token);
    console.error("Codex public remote-auth completion error:", err);
    return NextResponse.json(
      { success: false, error: sanitizeErrorMessage(err?.message) || "Failed to save connection" },
      { status: 500 }
    );
  }
}

/**
 * Complete a Claude `code_paste` ticket using server-side PKCE verifier/state.
 */
export async function completeClaudeRemoteConnect(
  token: string,
  data: CodePasteRemoteCompletePayload
): Promise<NextResponse> {
  const ticket = claimDeviceFlowTicket(token, "claude");
  if (!ticket) {
    return NextResponse.json(
      { success: false, error: "This link is invalid, already used, or expired." },
      { status: 410 }
    );
  }

  const pkce = ticket.pkce;
  if (!pkce || !pkce.codeVerifier || !pkce.state || !pkce.redirectUri) {
    releaseDeviceFlowTicket(token);
    return NextResponse.json(
      { success: false, error: "Invalid link state. Please request a new link." },
      { status: 500 }
    );
  }

  // Extract clean authorization code and state (supports `code#state` or separate fields).
  let cleanCode = data.code.trim();
  let fragmentState = "";
  const hashIdx = cleanCode.indexOf("#");
  if (hashIdx !== -1) {
    fragmentState = cleanCode.slice(hashIdx + 1).trim();
    cleanCode = cleanCode.slice(0, hashIdx).trim();
  }

  const bodyState = typeof data.state === "string" ? data.state.trim() : "";

  if (!cleanCode) {
    releaseDeviceFlowTicket(token);
    return NextResponse.json(
      { success: false, error: "Authorization code is required." },
      { status: 400 }
    );
  }

  if (fragmentState && bodyState && fragmentState !== bodyState) {
    releaseDeviceFlowTicket(token);
    return NextResponse.json({ success: false, error: "OAuth state mismatch." }, { status: 400 });
  }

  const effectiveState = fragmentState || bodyState;
  if (!effectiveState || !safeEqual(effectiveState, pkce.state)) {
    releaseDeviceFlowTicket(token);
    return NextResponse.json({ success: false, error: "OAuth state mismatch." }, { status: 400 });
  }

  let tokenData: any;
  let proxy: any;
  try {
    proxy = await resolveProxyForProvider("claude");
    // Note: exchangeTokens() already runs claude.exchangeToken + postExchange + mapTokens
    // and returns camelCase tokenData; do NOT pass it through finalizeTokens().
    tokenData = await runWithProxyContextOrDirect(proxy, () =>
      exchangeTokens("claude", cleanCode, pkce.redirectUri, pkce.codeVerifier, effectiveState)
    );
  } catch (exchangeErr: any) {
    releaseDeviceFlowTicket(token);
    console.error("Claude public remote-auth token exchange error:", exchangeErr);
    return NextResponse.json(
      {
        success: false,
        error: sanitizeErrorMessage(exchangeErr?.message) || "Token exchange failed",
      },
      { status: 400 }
    );
  }

  try {
    const connection = await persistOAuthConnection("claude", tokenData, ticket.connectionId, {
      strictConnectionId: Boolean(ticket.connectionId),
    });

    void syncExtensionModelsOnConnect("claude", connection?.id, proxy).catch(() => {});

    completeDeviceFlowTicket(token, {
      connectionId: connection.id,
      email: connection.email ?? null,
    });

    return NextResponse.json({
      success: true,
      connection: { id: connection.id, provider: connection.provider, email: connection.email },
    });
  } catch (persistErr: any) {
    if (persistErr instanceof TargetConnectionNotFoundError) {
      revokeDeviceFlowTicket(token);
      return NextResponse.json(
        { success: false, error: "The target connection no longer exists." },
        { status: 410 }
      );
    }
    releaseDeviceFlowTicket(token);
    console.error("Claude public remote-auth persistence error:", persistErr);
    return NextResponse.json(
      {
        success: false,
        error: sanitizeErrorMessage(persistErr?.message) || "Failed to save connection",
      },
      { status: 500 }
    );
  }
}
