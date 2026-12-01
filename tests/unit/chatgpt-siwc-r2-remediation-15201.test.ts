import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import React from "react";

const dataDir = mkdtempSync(join(tmpdir(), "omniroute-siwc-r2-"));
process.env.DATA_DIR = dataDir;
process.env.STORAGE_ENCRYPTION_KEY = "siwc-r2-test-only-encryption-key";
process.env.JWT_SECRET = "siwc-r2-test-only-dashboard-secret";

const { CHATGPT_PLAN_SCOPE } = await import("../../open-sse/config/chatgpt.ts");
const { ChatGptExecutor } = await import("../../open-sse/executors/chatgpt.ts");
const { _clearTokenRotationMap } = await import("../../open-sse/services/tokenRefresh.ts");
const { checkAndRefreshToken } = await import("../../src/sse/services/tokenRefresh.ts");
const db = await import("../../src/lib/db/providers.ts");
const core = await import("../../src/lib/db/core.ts");
const sharedComponents = await import("../../src/shared/components/index.tsx");
const { default: ChatGptOAuthModalDirect } =
  await import("../../src/shared/components/ChatGptOAuthModal.tsx");
const { default: ProviderModalsPanel } =
  await import("../../src/app/(dashboard)/dashboard/providers/[id]/components/ProviderModalsPanel.tsx");
const { WizardOAuthModal } =
  await import("../../src/app/(dashboard)/dashboard/providers/components/onboarding/ProviderOnboardingWizard.tsx");
const { getWizardOAuthProviderOptions } =
  await import("../../src/app/(dashboard)/dashboard/providers/components/onboarding/providerOnboardingCatalog.ts");

test.after(() => {
  core.resetDbInstance();
  rmSync(dataDir, { recursive: true, force: true });
});

function collectElements(node: unknown, acc: React.ReactElement[] = []): React.ReactElement[] {
  if (!node) return acc;
  if (Array.isArray(node)) {
    for (const child of node) collectElements(child, acc);
    return acc;
  }
  if (React.isValidElement(node)) {
    acc.push(node);
    const props = node.props as { children?: unknown };
    if (props && "children" in props) collectElements(props.children, acc);
  }
  return acc;
}

type PanelProps = Parameters<typeof ProviderModalsPanel>[0];

function makePanelProps(overrides: Partial<PanelProps> = {}): PanelProps {
  const noop = () => {};
  const asyncNoop = async () => {};
  const t = Object.assign((key: string) => key, { has: () => false }) as PanelProps["t"];
  return {
    providerId: "chatgpt",
    providerInfo: { name: "ChatGPT" },
    isCompatible: false,
    isAnthropicProtocolCompatible: false,
    isCcCompatible: false,
    isCommandCode: false,
    isUpstreamProxyProvider: false,
    subscriptionRisk: false,
    showRiskNoticeModal: false,
    handleConfirmRiskNotice: noop,
    handleCancelRiskNotice: noop,
    showKimiAuthMethodModal: false,
    setShowKimiAuthMethodModal: noop,
    showOAuthModal: true,
    reauthConnection: null,
    handleOAuthSuccess: noop,
    setShowOAuthModal: noop,
    showSiliconFlowEndpointModal: false,
    setSiliconFlowInitialBaseUrl: noop,
    setShowSiliconFlowEndpointModal: noop,
    setShowAddApiKeyModal: noop,
    showAddApiKeyModal: false,
    siliconFlowInitialBaseUrl: undefined,
    commandCodeAuthState: { phase: "idle" },
    handleStartCommandCodeAuth: noop,
    handleSaveApiKey: asyncNoop,
    handleCloseAddApiKeyModal: noop,
    batchDeleteConfirmOpen: false,
    setBatchDeleteConfirmOpen: noop,
    handleBatchDeleteConfirm: noop,
    selectedIds: new Set<string>(),
    batchDeleting: false,
    deleteConfirm: {
      open: false,
      connection: null,
      deleting: false,
      openConfirm: noop,
      closeConfirm: noop,
      confirmDelete: asyncNoop,
    } as unknown as PanelProps["deleteConfirm"],
    applyCodexModalConnectionId: null,
    setApplyCodexModalConnectionId: noop,
    applyingCodexAuthId: null,
    handleApplyCodexAuthLocal: asyncNoop,
    importCodexModalOpen: false,
    setImportCodexModalOpen: noop,
    fetchConnections: asyncNoop,
    externalLinkModalOpen: false,
    setExternalLinkModalOpen: noop,
    externalLinkLoading: false,
    externalLinkError: null,
    externalLinkUrl: null,
    externalLinkCopied: false,
    externalLinkCopy: noop,
    showEditModal: false,
    setShowEditModal: noop,
    selectedConnection: null,
    handleUpdateConnection: async () => null,
    handleCompatibleImportWithProgress: asyncNoop,
    showEditNodeModal: false,
    setShowEditNodeModal: noop,
    providerNode: null,
    handleUpdateNode: asyncNoop,
    codexCliGuideOpen: false,
    setCodexCliGuideOpen: noop,
    applyClaudeModalConnectionId: null,
    setApplyClaudeModalConnectionId: noop,
    applyingClaudeAuthId: null,
    handleApplyClaudeAuthLocal: asyncNoop,
    importClaudeModalOpen: false,
    setImportClaudeModalOpen: noop,
    importGrokCliModalOpen: false,
    setImportGrokCliModalOpen: noop,
    batchTestResults: null,
    setBatchTestResults: noop,
    emailsVisible: true,
    proxyTarget: null,
    setProxyTarget: noop,
    fetchProxyConfig: asyncNoop,
    importProgress: {
      importing: false,
      total: 0,
      completed: 0,
      succeeded: 0,
      failed: 0,
      currentModel: "",
      results: [],
    } as unknown as PanelProps["importProgress"],
    showImportModal: false,
    setShowImportModal: noop,
    showTutorialModal: false,
    setShowTutorialModal: noop,
    t,
    ...overrides,
  };
}

test("ChatGptOAuthModal is exported and wired into ProviderModalsPanel for both connect and reauthorization", () => {
  assert.equal(sharedComponents.ChatGptOAuthModal, ChatGptOAuthModalDirect);

  const onSuccess = () => {};
  const closedValues: boolean[] = [];
  const setShowOAuthModal = (open: boolean) => closedValues.push(open);

  // Connect flow (no reauthConnection)
  const connectTree = ProviderModalsPanel(
    makePanelProps({
      providerId: "chatgpt",
      showOAuthModal: true,
      reauthConnection: null,
      handleOAuthSuccess: onSuccess,
      setShowOAuthModal,
    })
  );
  const connectElements = collectElements(connectTree);
  const chatgptConnectModals = connectElements.filter(
    (el) => el.type === sharedComponents.ChatGptOAuthModal
  );
  const genericConnectModals = connectElements.filter(
    (el) => el.type === sharedComponents.OAuthModal
  );
  assert.equal(chatgptConnectModals.length, 1, "chatgpt connect must render ChatGptOAuthModal");
  assert.equal(
    genericConnectModals.length,
    0,
    "chatgpt connect must not fall through to OAuthModal"
  );
  const connectProps = chatgptConnectModals[0].props as {
    isOpen: boolean;
    reauthConnection: unknown;
    onSuccess: () => void;
    onClose: () => void;
  };
  assert.equal(connectProps.isOpen, true);
  assert.equal(connectProps.reauthConnection, null);
  assert.equal(connectProps.onSuccess, onSuccess);
  connectProps.onClose();
  assert.deepEqual(closedValues, [false]);

  // Reauthorization flow (with existing connection)
  const reauthConnection = {
    id: "conn-chatgpt-reauth-1",
    provider: "chatgpt",
  } as PanelProps["reauthConnection"];
  const reauthTree = ProviderModalsPanel(
    makePanelProps({
      providerId: "chatgpt",
      showOAuthModal: true,
      reauthConnection,
      handleOAuthSuccess: onSuccess,
      setShowOAuthModal,
    })
  );
  const reauthElements = collectElements(reauthTree);
  const chatgptReauthModals = reauthElements.filter(
    (el) => el.type === sharedComponents.ChatGptOAuthModal
  );
  const genericReauthModals = reauthElements.filter(
    (el) => el.type === sharedComponents.OAuthModal
  );
  assert.equal(chatgptReauthModals.length, 1, "chatgpt reauth must render ChatGptOAuthModal");
  assert.equal(genericReauthModals.length, 0, "chatgpt reauth must not fall through to OAuthModal");
  const reauthProps = chatgptReauthModals[0].props as {
    isOpen: boolean;
    reauthConnection: { id?: string } | null;
    onSuccess: () => void;
    onClose: () => void;
  };
  assert.equal(reauthProps.isOpen, true);
  assert.deepEqual(reauthProps.reauthConnection, reauthConnection);
  assert.equal(reauthProps.onSuccess, onSuccess);
  reauthProps.onClose();
  assert.deepEqual(closedValues, [false, false]);

  // Control: generic OAuth provider still routes to OAuthModal
  const codexTree = ProviderModalsPanel(
    makePanelProps({
      providerId: "codex",
      providerInfo: { name: "Codex" },
      showOAuthModal: true,
    })
  );
  const codexElements = collectElements(codexTree);
  assert.equal(
    codexElements.filter((el) => el.type === sharedComponents.OAuthModal).length,
    1,
    "generic OAuth provider must continue using OAuthModal"
  );
  assert.equal(
    codexElements.filter((el) => el.type === sharedComponents.ChatGptOAuthModal).length,
    0
  );
});

test("ProviderOnboardingWizard exposes ChatGPT and routes it to ChatGptOAuthModal", () => {
  const oauthOptions = getWizardOAuthProviderOptions();
  const chatgptOption = oauthOptions.find((option) => option.id === "chatgpt");
  assert.ok(chatgptOption, "onboarding wizard OAuth catalog must include chatgpt");

  const onSuccess = () => {};
  const onClose = () => {};
  const chatgptEl = WizardOAuthModal({
    selectedProvider: chatgptOption!,
    isOpen: true,
    onSuccess,
    onClose,
  });
  assert.equal(
    chatgptEl.type,
    sharedComponents.ChatGptOAuthModal,
    "onboarding wizard must render ChatGptOAuthModal for chatgpt"
  );
  assert.equal((chatgptEl.props as { isOpen: boolean }).isOpen, true);
  assert.equal((chatgptEl.props as { onSuccess: () => void }).onSuccess, onSuccess);
  assert.equal((chatgptEl.props as { onClose: () => void }).onClose, onClose);

  const codexOption = oauthOptions.find((option) => option.id === "codex");
  assert.ok(codexOption);
  const codexEl = WizardOAuthModal({
    selectedProvider: codexOption!,
    isOpen: true,
    onSuccess,
    onClose,
  });
  assert.equal(
    codexEl.type,
    sharedComponents.OAuthModal,
    "onboarding wizard must keep generic OAuthModal for other providers"
  );
});

test("checkAndRefreshToken carries refreshed ChatGPT providerSpecificData so ChatGptExecutor blocks withdrawn scopes locally", async (t) => {
  _clearTokenRotationMap();
  const futureEarliest = Math.floor(Date.now() / 1000) + 1800;
  const conn = await db.createProviderConnection({
    provider: "chatgpt",
    authType: "oauth",
    name: "Proactive refresh scope withdrawal",
    accessToken: "stale-access",
    refreshToken: "proactive-narrow-refresh",
    expiresAt: "2020-01-01T00:00:00Z",
    providerSpecificData: {
      issuer: "https://auth.openai.com",
      subject: "sub-narrow",
      clientId: "oaiapp_narrow",
      scopes: [CHATGPT_PLAN_SCOPE],
      earliestRefreshAt: 0,
    },
  });

  const fetchedUrls: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string) => {
    const urlStr = String(url);
    fetchedUrls.push(urlStr);
    if (urlStr === "https://auth.openai.com/api/accounts/oauth/token") {
      return Response.json({
        access_token: "narrowed-access",
        refresh_token: "narrowed-refresh",
        expires_in: 3600,
        scope: "openid profile",
        earliest_refresh_at: futureEarliest,
      });
    }
    throw new Error(`Unexpected upstream call after scope withdrawal: ${urlStr}`);
  });

  const refreshedCredentials = await checkAndRefreshToken("chatgpt", {
    ...conn,
    connectionId: conn.id,
  });

  assert.equal(refreshedCredentials.accessToken, "narrowed-access");
  assert.equal(refreshedCredentials.refreshToken, "narrowed-refresh");
  assert.equal(refreshedCredentials.providerSpecificData?.earliestRefreshAt, futureEarliest);
  assert.deepEqual(refreshedCredentials.providerSpecificData?.scopes, ["openid", "profile"]);

  const executor = new ChatGptExecutor();
  const result = await executor.execute({
    model: "gpt-5",
    stream: true,
    body: { input: "Hello" },
    credentials: refreshedCredentials,
  });

  assert.ok(result instanceof Response);
  assert.equal(result.status, 403, "withdrawn plan scope must fail locally with 403");
  assert.deepEqual(
    fetchedUrls,
    ["https://auth.openai.com/api/accounts/oauth/token"],
    "no upstream inference call may be dispatched after scope withdrawal"
  );
});

test("ChatGptExecutor preserves retryable HTTP statuses on temporary refresh failures and reserves 401 for unrecoverable errors", async (t) => {
  const executor = new ChatGptExecutor();

  // 1. Expired access token before earliestRefreshAt -> 503 (refresh_not_ready), no upstream call
  let fetchCalls = 0;
  let fetchHandler: (url: string) => Promise<Response> = async () => {
    throw new Error("must not call token endpoint before earliestRefreshAt");
  };
  t.mock.method(globalThis, "fetch", async (url: string) => {
    fetchCalls++;
    return fetchHandler(String(url));
  });

  const notReady = await executor.execute({
    model: "gpt-5",
    stream: true,
    body: { input: "Hello" },
    credentials: {
      accessToken: "expired-access",
      refreshToken: "not-ready-refresh",
      expiresAt: "2020-01-01T00:00:00Z",
      providerSpecificData: {
        clientId: "oaiapp_notready",
        scopes: [CHATGPT_PLAN_SCOPE],
        earliestRefreshAt: Math.floor(Date.now() / 1000) + 300,
      },
    },
  });
  assert.ok(notReady instanceof Response);
  assert.equal(notReady.status, 503);
  assert.equal(fetchCalls, 0);
  assert.doesNotMatch(await notReady.text(), /sign in again/i);

  // 2. Transient 502 from token endpoint -> preserve 502
  fetchHandler = async () => new Response("bad gateway", { status: 502 });
  const transient502 = await executor.execute({
    model: "gpt-5",
    stream: true,
    body: { input: "Hello" },
    credentials: {
      accessToken: "expired-access",
      refreshToken: "transient-502-refresh",
      expiresAt: "2020-01-01T00:00:00Z",
      providerSpecificData: {
        clientId: "oaiapp_502",
        scopes: [CHATGPT_PLAN_SCOPE],
      },
    },
  });
  assert.ok(transient502 instanceof Response);
  assert.equal(transient502.status, 502);
  assert.doesNotMatch(await transient502.text(), /sign in again/i);

  // 3. Rate limit 429 from token endpoint -> preserve 429
  fetchHandler = async () => Response.json({ error: "rate_limit_exceeded" }, { status: 429 });
  const rateLimited429 = await executor.execute({
    model: "gpt-5",
    stream: true,
    body: { input: "Hello" },
    credentials: {
      accessToken: "expired-access",
      refreshToken: "transient-429-refresh",
      expiresAt: "2020-01-01T00:00:00Z",
      providerSpecificData: {
        clientId: "oaiapp_429",
        scopes: [CHATGPT_PLAN_SCOPE],
      },
    },
  });
  assert.ok(rateLimited429 instanceof Response);
  assert.equal(rateLimited429.status, 429);
  assert.doesNotMatch(await rateLimited429.text(), /sign in again/i);

  // 4. Non-retryable HTTP status classified as temporary_refresh_error -> fall back to 503
  fetchHandler = async () => Response.json({ error: "temporarily_unavailable" }, { status: 400 });
  const fallback503 = await executor.execute({
    model: "gpt-5",
    stream: true,
    body: { input: "Hello" },
    credentials: {
      accessToken: "expired-access",
      refreshToken: "transient-400-refresh",
      expiresAt: "2020-01-01T00:00:00Z",
      providerSpecificData: {
        clientId: "oaiapp_400",
        scopes: [CHATGPT_PLAN_SCOPE],
      },
    },
  });
  assert.ok(fallback503 instanceof Response);
  assert.equal(fallback503.status, 503);
  assert.doesNotMatch(await fallback503.text(), /sign in again/i);

  // 5. Unrecoverable refresh error (invalid_grant) -> 401 with sign-in guidance
  fetchHandler = async () => Response.json({ error: "invalid_grant" }, { status: 400 });
  const unrecoverable401 = await executor.execute({
    model: "gpt-5",
    stream: true,
    body: { input: "Hello" },
    credentials: {
      accessToken: "expired-access",
      refreshToken: "invalid-grant-refresh",
      expiresAt: "2020-01-01T00:00:00Z",
      providerSpecificData: {
        clientId: "oaiapp_401",
        scopes: [CHATGPT_PLAN_SCOPE],
      },
    },
  });
  assert.ok(unrecoverable401 instanceof Response);
  assert.equal(unrecoverable401.status, 401);
  assert.match(await unrecoverable401.text(), /sign in again/i);
});
