import { generateAuthData } from "@/lib/oauth/providers";
import { CLAUDE_CONFIG } from "@/lib/oauth/constants/oauth";
import {
  createDeviceFlowTicket,
  getDeviceFlowTicketStatus,
  type DeviceFlowTicketResult,
  type DeviceFlowTicketStatus,
} from "@/lib/oauth/deviceFlowTickets";
import { getProviderConnectionById } from "@/models";
import {
  REMOTE_LINK_CAPABLE_PROVIDERS,
  supportsRemoteAuthLink,
} from "@/shared/constants/remoteAuthLinks";

export interface RemoteAuthLinkErrorResult {
  ok: false;
  status: number;
  error: string;
}

export interface RemoteAuthLinkCreateSuccessResult {
  ok: true;
  data: {
    url: string;
    token: string;
    expiresAt: string;
  };
}

export type RemoteAuthLinkCreateResult =
  RemoteAuthLinkCreateSuccessResult | RemoteAuthLinkErrorResult;

export interface RemoteAuthLinkStatusSuccessResult {
  ok: true;
  data: {
    status: DeviceFlowTicketStatus | "expired";
    connection: DeviceFlowTicketResult | null;
  };
}

export type RemoteAuthLinkStatusResult =
  RemoteAuthLinkStatusSuccessResult | RemoteAuthLinkErrorResult;

/** Type guard compatible with both strictNullChecks: true and false. */
export function isRemoteAuthLinkError(
  result: RemoteAuthLinkCreateResult | RemoteAuthLinkStatusResult
): result is RemoteAuthLinkErrorResult {
  return !result.ok;
}

/**
 * Create a single-use, 24-hour public remote auth link ticket for a supported
 * provider (`codex` or `claude`).
 *
 * For `claude`, builds the PKCE verifier/challenge, state, and Anthropic
 * authorize URL server-side and stores them on the ticket. PKCE secrets are
 * NEVER returned in the API response.
 */
export async function createRemoteAuthLink(
  provider: string,
  options: { connectionId?: string; baseUrl: string }
): Promise<RemoteAuthLinkCreateResult> {
  if (!supportsRemoteAuthLink(provider)) {
    return {
      ok: false,
      status: 400,
      error: `public-link not supported for provider: ${provider}. Supported: ${[...REMOTE_LINK_CAPABLE_PROVIDERS].join(", ")}`,
    };
  }

  const connectionId = options.connectionId?.trim() || undefined;
  if (connectionId) {
    const existing: any = await getProviderConnectionById(connectionId);
    if (!existing) {
      return {
        ok: false,
        status: 404,
        error: "Connection not found",
      };
    }
    if (existing.provider !== provider) {
      return {
        ok: false,
        status: 400,
        error: `connectionId does not belong to provider: ${provider}`,
      };
    }
    if (existing.authType !== "oauth") {
      return {
        ok: false,
        status: 400,
        error: "Remote auth links require an OAuth connection",
      };
    }
  }

  if (provider === "claude") {
    const authData = generateAuthData("claude", CLAUDE_CONFIG.redirectUri);
    if (!authData.authUrl || !authData.codeVerifier || !authData.state) {
      return {
        ok: false,
        status: 500,
        error: "Failed to initialize Claude OAuth authorization data",
      };
    }
    const { token, expiresAt } = createDeviceFlowTicket(provider, connectionId, {
      flowKind: "code_paste",
      pkce: {
        codeVerifier: authData.codeVerifier,
        state: authData.state,
        redirectUri: CLAUDE_CONFIG.redirectUri,
        authUrl: authData.authUrl,
      },
    });
    return {
      ok: true,
      data: {
        url: `${options.baseUrl}/connect/${provider}/${token}`,
        token,
        expiresAt: new Date(expiresAt).toISOString(),
      },
    };
  }

  const { token, expiresAt } = createDeviceFlowTicket(provider, connectionId, {
    flowKind: "browser_device",
  });
  return {
    ok: true,
    data: {
      url: `${options.baseUrl}/connect/${provider}/${token}`,
      token,
      expiresAt: new Date(expiresAt).toISOString(),
    },
  };
}

/**
 * Look up status for a public remote auth link ticket, verifying provider
 * capability and isolating cross-provider tickets (wrong provider -> expired).
 */
export function getRemoteAuthLinkStatus(
  provider: string,
  token: string
): RemoteAuthLinkStatusResult {
  if (!supportsRemoteAuthLink(provider)) {
    return {
      ok: false,
      status: 400,
      error: `public-link-status not supported for provider: ${provider}. Supported: ${[...REMOTE_LINK_CAPABLE_PROVIDERS].join(", ")}`,
    };
  }

  const { status, result } = getDeviceFlowTicketStatus(token, provider);
  return {
    ok: true,
    data: { status, connection: result },
  };
}
