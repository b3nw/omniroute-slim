// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ConnectionsHeaderToolbar from "@/app/(dashboard)/dashboard/providers/[id]/components/ConnectionsHeaderToolbar";
import EmptyConnectionsPlaceholder from "@/app/(dashboard)/dashboard/providers/[id]/components/EmptyConnectionsPlaceholder";
import ExternalLinkModal from "@/app/(dashboard)/dashboard/providers/[id]/components/ExternalLinkModal";
import { useExternalLinkFlow } from "@/app/(dashboard)/dashboard/providers/[id]/hooks/useExternalLinkFlow";
import type { ProviderMessageTranslator } from "@/app/(dashboard)/dashboard/providers/[id]/providerPageHelpers";

const translators = new Map<
  string,
  ((key: string, values?: Record<string, unknown>) => string) & { has?: (key: string) => boolean }
>();

vi.mock("next-intl", () => ({
  useTranslations: (ns: string) => {
    let t = translators.get(ns);
    if (!t) {
      t = ((key: string) => `${ns}.${key}`) as ((
        key: string,
        values?: Record<string, unknown>
      ) => string) & { has?: (key: string) => boolean };
      t.has = () => false;
      translators.set(ns, t);
    }
    return t;
  },
}));

const cleanups: Array<() => void> = [];

function renderComponent(node: React.ReactElement) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => root.render(node));
  cleanups.push(() => {
    act(() => root.unmount());
    container.remove();
  });
  return container;
}

const t = ((key: string) => key) as ProviderMessageTranslator;
t.has = () => false;

function getButton(container: HTMLElement, label: string): HTMLButtonElement | undefined {
  return Array.from(container.querySelectorAll("button")).find((button) =>
    button.textContent?.includes(label)
  );
}

function makeToolbarProps(providerId: string, openExternalLinkFlow = vi.fn()) {
  const gateConnectionFlow = vi.fn((cb: () => void) => cb());
  return {
    gateConnectionFlow,
    openExternalLinkFlow,
    props: {
      providerId,
      providerInfo: { id: providerId, name: providerId === "claude" ? "Claude Code" : "Codex" },
      isCompatible: false,
      isCommandCode: false,
      isOAuth: true,
      supportsDualAuth: false,
      providerSupportsPat: false,
      connections: [{ id: "conn-1", authType: "oauth" }],
      batchTesting: false,
      batchRetesting: false,
      retestingId: null,
      proxyConfig: null,
      reorderingByAvailability: false,
      handleReorderByAvailability: vi.fn(),
      preferClaudeCodeForUnprefixedClaudeModels: false,
      claudeRoutingSettingsLoaded: true,
      claudeRoutingSettingsLoadError: null,
      savingClaudeRoutingPreference: false,
      handleToggleClaudeRoutingPreference: vi.fn(),
      loadClaudeRoutingSettings: vi.fn(),
      codexGlobalServiceMode: "auto",
      codexGlobalServiceModeOptions: [],
      codexSettingsLoaded: true,
      codexSettingsLoadError: null,
      savingCodexGlobalServiceMode: false,
      handleChangeCodexGlobalServiceMode: vi.fn(),
      loadCodexSettings: vi.fn(),
      onSetProxyTarget: vi.fn(),
      handleDistributeProxies: vi.fn(),
      handleBatchTestAll: vi.fn(),
      gateConnectionFlow,
      openApiKeyAddFlow: vi.fn(),
      openPrimaryAddFlow: vi.fn(),
      openExternalLinkFlow,
      handleOpenCommandCodeConnect: vi.fn(),
      commandCodeAuthState: { phase: "idle" },
      onOpenOAuthModal: vi.fn(),
      onOpenCodexCliGuide: vi.fn(),
      onOpenImportCodex: vi.fn(),
      onOpenImportClaude: vi.fn(),
      onOpenImportGemini: vi.fn(),
      onOpenImportGrokCli: vi.fn(),
      t,
    } as React.ComponentProps<typeof ConnectionsHeaderToolbar>,
  };
}

describe("dashboard remote auth link UI generalization", () => {
  beforeEach(() => {
    (
      globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;
  });

  afterEach(() => {
    while (cleanups.length) cleanups.pop()?.();
    document.body.innerHTML = "";
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("ConnectionsHeaderToolbar renders Generate Auth Link for claude and codex, not gemini-cli", () => {
    const claude = makeToolbarProps("claude");
    const claudeContainer = renderComponent(<ConnectionsHeaderToolbar {...claude.props} />);
    const claudeBtn = getButton(claudeContainer, "Generate Auth Link");
    expect(claudeBtn).toBeDefined();
    act(() => claudeBtn!.click());
    expect(claude.gateConnectionFlow).toHaveBeenCalledWith(claude.openExternalLinkFlow);
    expect(claude.openExternalLinkFlow).toHaveBeenCalledOnce();

    const codex = makeToolbarProps("codex");
    const codexContainer = renderComponent(<ConnectionsHeaderToolbar {...codex.props} />);
    expect(getButton(codexContainer, "Generate Auth Link")).toBeDefined();

    const gemini = makeToolbarProps("gemini-cli");
    const geminiContainer = renderComponent(<ConnectionsHeaderToolbar {...gemini.props} />);
    expect(getButton(geminiContainer, "Generate Auth Link")).toBeUndefined();
  });

  it("EmptyConnectionsPlaceholder renders Generate Auth Link for claude and codex when callback is provided", () => {
    const openExternalLinkFlow = vi.fn();
    const gateConnectionFlow = vi.fn((cb: () => void) => cb());
    const baseProps = {
      isOAuth: true,
      isCompatible: false,
      isCommandCode: false,
      supportsDualAuth: false,
      providerSupportsPat: false,
      commandCodeAuthState: { phase: "idle" },
      gateConnectionFlow,
      openApiKeyAddFlow: vi.fn(),
      openPrimaryAddFlow: vi.fn(),
      handleOpenCommandCodeConnect: vi.fn(),
      onOpenOAuthModal: vi.fn(),
      onOpenImportCodex: vi.fn(),
      onOpenImportClaude: vi.fn(),
      onOpenImportGemini: vi.fn(),
      onOpenImportGrokCli: vi.fn(),
      t,
    };

    const claudeContainer = renderComponent(
      <EmptyConnectionsPlaceholder
        {...baseProps}
        providerId="claude"
        {...({ openExternalLinkFlow } as any)}
      />
    );
    const btn = getButton(claudeContainer, "Generate Auth Link");
    expect(btn).toBeDefined();
    act(() => btn!.click());
    expect(openExternalLinkFlow).toHaveBeenCalledOnce();

    const geminiContainer = renderComponent(
      <EmptyConnectionsPlaceholder
        {...baseProps}
        providerId="gemini-cli"
        {...({ openExternalLinkFlow } as any)}
      />
    );
    expect(getButton(geminiContainer, "Generate Auth Link")).toBeUndefined();
  });

  it("ExternalLinkModal interpolates providerName instead of hardcoding Codex", () => {
    const container = renderComponent(
      <ExternalLinkModal
        isOpen={true}
        onClose={vi.fn()}
        loading={false}
        error={null}
        url="https://router.example/connect/claude/abc"
        copied={false}
        onCopy={vi.fn()}
        {...({ providerName: "Claude Code" } as any)}
      />
    );

    const text = document.body.textContent || container.textContent || "";
    expect(text).toContain("Claude Code");
    expect(text).not.toContain("OpenAI");
  });

  it("useExternalLinkFlow supports claude, optional connectionId, ignores synthetic args, and notifies with providerName", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    fetchMock
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          url: "https://router.example/connect/claude/tok-1",
          token: "tok-1",
          expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          status: "completed",
          connection: { connectionId: "conn-99", email: "alice@example.com" },
        }),
      });

    const notify = { success: vi.fn(), error: vi.fn() };
    const fetchConnections = vi.fn();
    let hookApi: any;

    function Harness() {
      hookApi = (useExternalLinkFlow as any)({
        providerId: "claude",
        providerName: "Claude Code",
        notify,
        fetchConnections,
      });
      return null;
    }

    renderComponent(<Harness />);

    await act(async () => {
      await hookApi.openExternalLinkFlow("conn-99");
    });

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/oauth/claude/public-link",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ connectionId: "conn-99" }),
      })
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(3100);
    });

    expect(notify.success).toHaveBeenCalledWith(expect.stringContaining("Claude Code"));
    expect(fetchConnections).toHaveBeenCalledOnce();

    // Non-string argument (e.g. synthetic click event) must send {}
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        url: "https://router.example/connect/claude/tok-2",
        token: "tok-2",
      }),
    });
    await act(async () => {
      await hookApi.openExternalLinkFlow({ nativeEvent: true });
    });
    expect(fetchMock).toHaveBeenLastCalledWith(
      "/api/oauth/claude/public-link",
      expect.objectContaining({
        body: JSON.stringify({}),
      })
    );
  });
});
