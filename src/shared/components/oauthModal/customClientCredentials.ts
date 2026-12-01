/** Connection being re-authenticated through OAuthModal. */
export type ReauthConnection = { id?: string; providerSpecificData?: Record<string, unknown> };

/**
 * Initial credentials for an extension-provided OAuth config step. Re-auth prefills the
 * connection's stored client ID; the secret always starts blank because the API never
 * returns it (POST /exchange falls back to the stored secret when it is left blank).
 */
export function initialCustomClientCredentials(reauthConnection?: ReauthConnection | null): {
  clientId: string;
  clientSecret: string;
} {
  const clientId = reauthConnection?.providerSpecificData?.clientId;
  return { clientId: typeof clientId === "string" ? clientId : "", clientSecret: "" };
}

/**
 * Whether an extension config step may start the OAuth flow: a client ID is always
 * required, a client secret only for new connections (re-auth keeps the stored one).
 */
export function canSubmitCustomClientCredentials(
  clientId: string,
  clientSecret: string,
  isReauth: boolean
): boolean {
  return clientId.trim().length > 0 && (isReauth || clientSecret.trim().length > 0);
}
