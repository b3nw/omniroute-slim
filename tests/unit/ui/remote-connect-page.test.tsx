// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const translators = new Map<
  string,
  ((key: string) => string) & { has?: (key: string) => boolean }
>();

vi.mock("next-intl", () => ({
  useTranslations: (ns: string) => {
    let t = translators.get(ns);
    if (!t) {
      t = ((key: string) => `${ns}.${key}`) as ((key: string) => string) & {
        has?: (key: string) => boolean;
      };
      t.has = () => false;
      translators.set(ns, t);
    }
    return t;
  },
}));

const cleanups: Array<() => void> = [];

function renderElement(node: React.ReactElement) {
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

function setInputValue(input: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto =
    input instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.dispatchEvent(new Event("change", { bubbles: true }));
}

describe("public remote connect page and ClaudeConnectClient", () => {
  const fetchMock = vi.fn();
  const openMock = vi.fn();

  beforeEach(() => {
    fetchMock.mockReset();
    openMock.mockReset();
    (
      globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("open", openMock);
  });

  afterEach(() => {
    while (cleanups.length) cleanups.pop()?.();
    document.body.innerHTML = "";
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it("exports dynamic = force-dynamic and dispatches claude, codex, and unsupported providers", async () => {
    const pageMod = await import("@/app/connect/[provider]/[token]/page");
    expect(pageMod.dynamic).toBe("force-dynamic");

    // Unsupported provider renders invalid/unsupported message without fetching
    const unsupportedEl = await pageMod.default({
      params: Promise.resolve({ provider: "gemini-cli", token: "tok-1" }),
    });
    const unsupportedContainer = renderElement(unsupportedEl);
    expect(unsupportedContainer.textContent).toContain("auth.unsupportedRemoteLinkTitle");
    expect(fetchMock).not.toHaveBeenCalled();

    // Codex provider delegates to CodexConnectClient (which validates /api/codex/connect/tok-2)
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ valid: true, provider: "codex" }),
    });
    const codexEl = await pageMod.default({
      params: Promise.resolve({ provider: "codex", token: "tok-2" }),
    });
    renderElement(codexEl);
    await act(async () => {
      await Promise.resolve();
    });
    expect(fetchMock).toHaveBeenCalledWith("/api/codex/connect/tok-2");
  });

  it("validates Claude link, opens authUrl with noopener,noreferrer, and submits parsed CODE#STATE", async () => {
    const { default: ClaudeConnectClient } =
      await import("@/app/connect/[provider]/[token]/ClaudeConnectClient");

    const authUrl = "https://claude.ai/oauth/authorize?code=true&state=st-1";
    fetchMock
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          valid: true,
          provider: "claude",
          flowKind: "code_paste",
          authUrl,
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          connection: { id: "c-1", provider: "claude", email: "user@example.com" },
        }),
      });

    const container = renderElement(<ClaudeConnectClient token="tok-claude-1" />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(fetchMock).toHaveBeenCalledWith("/api/connect/claude/tok-claude-1");

    const openBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("auth.openClaudeLogin")
    );
    expect(openBtn).toBeDefined();
    act(() => openBtn!.click());
    expect(openMock).toHaveBeenCalledWith(authUrl, "_blank", "noopener,noreferrer");

    const input = container.querySelector("input, textarea") as
      HTMLInputElement | HTMLTextAreaElement | null;
    expect(input).not.toBeNull();
    act(() => setInputValue(input!, "my_code_123#st-1"));

    const form = container.querySelector("form")!;
    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(fetchMock).toHaveBeenLastCalledWith(
      "/api/connect/claude/tok-claude-1",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ code: "my_code_123", state: "st-1" }),
      })
    );
    expect(container.textContent).toContain("auth.claudeConnected");
  });

  it("preserves pasted input on inline server error so visitor can retry with a callback URL", async () => {
    const { default: ClaudeConnectClient } =
      await import("@/app/connect/[provider]/[token]/ClaudeConnectClient");

    fetchMock
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          valid: true,
          provider: "claude",
          flowKind: "code_paste",
          authUrl: "https://claude.ai/oauth/authorize?code=true",
        }),
      })
      .mockResolvedValueOnce({
        ok: false,
        status: 400,
        json: async () => ({ success: false, error: "OAuth state mismatch." }),
      });

    const container = renderElement(<ClaudeConnectClient token="tok-claude-2" />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const input = container.querySelector("input, textarea") as
      HTMLInputElement | HTMLTextAreaElement;
    const callbackUrl = "https://platform.claude.com/oauth/code/callback?code=c9&state=wrong";
    act(() => setInputValue(input, callbackUrl));

    const form = container.querySelector("form")!;
    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.textContent).toContain("OAuth state mismatch.");
    expect(input.value).toBe(callbackUrl);
  });
});
