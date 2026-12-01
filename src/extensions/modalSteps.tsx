import type { ComponentType } from "react";

/** Props passed by OAuthModal to an extension-provided `${provider}-config` step. */
export type CustomConfigStepProps = {
  provider: string;
  /**
   * True when re-authenticating an existing connection. clientId is then prefilled from the
   * connection and a blank clientSecret keeps the stored one (see
   * canSubmitCustomClientCredentials in src/shared/components/oauthModal/customClientCredentials).
   */
  isReauth?: boolean;
  /** Required before the flow starts; sent to /authorize and the POST /exchange body. */
  clientId: string;
  setClientId: (value: string) => void;
  /** Optional; sent only in the POST /exchange body. Always starts blank. */
  clientSecret: string;
  setClientSecret: (value: string) => void;
  error?: string | null;
  setError: (value: string | null) => void;
  /** Safe to call right after setClientId/setClientSecret in the same handler. */
  startOAuthFlow: () => void;
  onClose: () => void;
};

/**
 * Extension point: OAuth modal config-step components, keyed by provider ID.
 *
 * Empty in public builds. Out-of-tree builds may replace this module; a
 * provider listed here gets a `${provider}-config` step before its OAuth flow.
 */
export const privateModalSteps: Record<string, ComponentType<CustomConfigStepProps>> = {};
