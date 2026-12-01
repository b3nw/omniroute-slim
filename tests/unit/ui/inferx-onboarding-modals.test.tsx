// @vitest-environment jsdom
//
// InferX credit-monitor onboarding — compatible InferX nodes hide the Base URL
// input, so `formData.baseUrl` used to be empty and `QuotaScrapingFields` never
// detected the node as InferX. The provider page now forwards the node's base URL
// (`nodeBaseUrl`) to the add/edit modals purely for detection; it must not be
// persisted as a `providerSpecificData.baseUrl` inference override.
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}));

vi.mock("@/store/notificationStore", () => ({
  useNotificationStore: () => ({ notify: vi.fn() }),
}));

vi.mock("@/store/emailPrivacyStore", () => ({
  default: () => ({ hidden: false, toggle: vi.fn() }),
}));

vi.mock(
  "@/app/(dashboard)/dashboard/providers/[id]/components/modals/providerTierFieldApi",
  () => ({
    fetchProviderTierOverride: vi.fn().mockResolvedValue(""),
    saveProviderTierOverride: vi.fn().mockResolvedValue(undefined),
  })
);

const { default: AddApiKeyModal } =
  await import("../../../src/app/(dashboard)/dashboard/providers/[id]/components/modals/AddApiKeyModal");
const { default: EditConnectionModal } =
  await import("../../../src/app/(dashboard)/dashboard/providers/[id]/components/modals/EditConnectionModal");

// Real compatible-node ids are `openai-compatible-<type>-<uuid>`.
const INFERX_NODE_ID = "openai-compatible-chat-inferx-node";
const INFERX_NODE_BASE_URL = "https://model.inferx.net/v1";
const OTHER_NODE_ID = "openai-compatible-chat-other-node";
const OTHER_NODE_BASE_URL = "https://api.together.xyz/v1";

const containers: Array<{ root: ReturnType<typeof createRoot>; el: HTMLDivElement }> = [];

function mount(node: React.ReactElement) {
  const el = document.createElement("div");
  document.body.appendChild(el);
  const root = createRoot(el);
  act(() => {
    root.render(node);
  });
  containers.push({ root, el });
  return el;
}

function renderAdd(props: Record<string, unknown>) {
  return mount(
    <AddApiKeyModal isOpen onSave={async () => undefined} onClose={() => {}} {...(props as any)} />
  );
}

function renderEdit(props: Record<string, unknown>) {
  return mount(
    <EditConnectionModal
      isOpen
      onSave={vi.fn().mockResolvedValue(undefined)}
      onClose={vi.fn()}
      {...(props as any)}
    />
  );
}

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!;
  act(() => {
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function waitFor(fn: () => boolean, timeoutMs = 2000) {
  const start = Date.now();
  while (!fn()) {
    if (Date.now() - start > timeoutMs) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, 20));
  }
}

const tenantInput = (el: HTMLElement) =>
  el.querySelector<HTMLInputElement>('input[name="inferxTenantId"]');
const cookieInput = (el: HTMLElement) =>
  el.querySelector<HTMLInputElement>('input[name="inferxSessionCookie"]');

function findInputByLabel(el: HTMLElement, labelText: string): HTMLInputElement | null {
  const label = Array.from(el.querySelectorAll("label")).find(
    (l) => l.textContent?.trim() === labelText
  );
  const forId = label?.getAttribute("for");
  if (forId) return document.getElementById(forId) as HTMLInputElement | null;
  return label?.parentElement?.querySelector<HTMLInputElement>("input") ?? null;
}

function clickSave(el: HTMLElement) {
  const saveBtn = Array.from(el.querySelectorAll("button")).find(
    (b) => b.textContent?.trim() === "save"
  );
  expect(saveBtn).toBeTruthy();
  act(() => {
    saveBtn!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
}

function expectInferxFields(el: HTMLElement) {
  expect(tenantInput(el)).not.toBeNull();
  const cookie = cookieInput(el);
  expect(cookie).not.toBeNull();
  // Secret masking: the session cookie is never rendered as plain text.
  expect(cookie!.type).toBe("password");
}

function expectNoInferxFields(el: HTMLElement) {
  expect(tenantInput(el)).toBeNull();
  expect(cookieInput(el)).toBeNull();
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal(
    "fetch",
    vi.fn(() =>
      Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ valid: true }),
      } as Response)
    )
  );
});

afterEach(() => {
  for (const { root, el } of containers.splice(0)) {
    act(() => root.unmount());
    el.remove();
  }
  vi.unstubAllGlobals();
});

describe("AddApiKeyModal — InferX onboarding fields", () => {
  it("renders masked InferX credit fields for a compatible node pointed at inferx.net", () => {
    const el = renderAdd({
      provider: INFERX_NODE_ID,
      providerName: "InferX",
      isCompatible: true,
      initialBaseUrl: INFERX_NODE_BASE_URL,
      nodeBaseUrl: INFERX_NODE_BASE_URL,
    });
    expectInferxFields(el);
  });

  it("detects the InferX node from nodeBaseUrl alone", () => {
    const el = renderAdd({
      provider: INFERX_NODE_ID,
      providerName: "InferX",
      isCompatible: true,
      nodeBaseUrl: INFERX_NODE_BASE_URL,
    });
    expectInferxFields(el);
  });

  it("forwards InferX credentials on save without persisting a baseUrl override", async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    const el = renderAdd({
      provider: INFERX_NODE_ID,
      providerName: "InferX",
      isCompatible: true,
      initialBaseUrl: INFERX_NODE_BASE_URL,
      nodeBaseUrl: INFERX_NODE_BASE_URL,
      onSave,
    });

    // No Base URL input is exposed for compatible nodes.
    expect(findInputByLabel(el, "baseUrlLabel")).toBeNull();

    const apiKey = el.querySelector<HTMLInputElement>(
      'input[type="password"]:not([name="inferxSessionCookie"])'
    )!;
    expect(apiKey).toBeTruthy();
    setInputValue(apiKey, "sk-inferx-test");
    setInputValue(tenantInput(el)!, "tenant-abc");
    setInputValue(cookieInput(el)!, "session=secret-cookie");

    clickSave(el);
    await waitFor(() => onSave.mock.calls.length > 0);

    const payload = onSave.mock.calls[0][0];
    expect(payload.providerSpecificData).toMatchObject({
      inferxTenantId: "tenant-abc",
      inferxSessionCookie: "session=secret-cookie",
    });
    expect(payload.providerSpecificData).not.toHaveProperty("baseUrl");
    expect(payload).not.toHaveProperty("baseUrl");
  });

  it("does not render InferX fields for a non-InferX compatible node", () => {
    const el = renderAdd({
      provider: OTHER_NODE_ID,
      providerName: "Together",
      isCompatible: true,
      initialBaseUrl: OTHER_NODE_BASE_URL,
      nodeBaseUrl: OTHER_NODE_BASE_URL,
    });
    expectNoInferxFields(el);
  });

  it("renders and saves InferX fields for the first-class inferx provider", async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    const el = renderAdd({ provider: "inferx", providerName: "InferX", isCompatible: false, onSave });
    expectInferxFields(el);

    const apiKey = el.querySelector<HTMLInputElement>(
      'input[type="password"]:not([name="inferxSessionCookie"])'
    )!;
    expect(apiKey).toBeTruthy();
    setInputValue(apiKey, "sk-inferx-test");
    setInputValue(tenantInput(el)!, "tenant-first-class");
    setInputValue(cookieInput(el)!, "session=first-class-cookie");

    clickSave(el);
    await waitFor(() => onSave.mock.calls.length > 0);

    expect(onSave.mock.calls[0][0].providerSpecificData).toMatchObject({
      inferxTenantId: "tenant-first-class",
      inferxSessionCookie: "session=first-class-cookie",
    });
  });

  it("renders InferX fields for the first-class provider regardless of initialBaseUrl", () => {
    const el = renderAdd({
      provider: "inferx",
      providerName: "InferX",
      isCompatible: false,
      initialBaseUrl: "https://example.com/v1",
    });
    expectInferxFields(el);
  });

  it("keeps SiliconFlow's selected endpoint and does not render InferX fields", () => {
    const el = renderAdd({
      provider: "siliconflow",
      providerName: "SiliconFlow",
      isCompatible: false,
      initialBaseUrl: "https://api.siliconflow.cn/v1",
    });
    expectNoInferxFields(el);
    const baseUrlInput = findInputByLabel(el, "baseUrlLabel");
    expect(baseUrlInput).not.toBeNull();
    expect(baseUrlInput!.value).toBe("https://api.siliconflow.cn/v1");
  });
});

describe("EditConnectionModal — InferX credit fields on compatible nodes", () => {
  it("renders masked InferX fields when the node base URL points at inferx.net", () => {
    const el = renderEdit({
      connection: {
        id: "conn-inferx",
        provider: INFERX_NODE_ID,
        authType: "apikey",
        name: "inferx",
        providerSpecificData: {},
      },
      providerId: INFERX_NODE_ID,
      nodeBaseUrl: INFERX_NODE_BASE_URL,
    });
    expectInferxFields(el);
  });

  it("does not render InferX fields for a non-InferX compatible node", () => {
    const el = renderEdit({
      connection: {
        id: "conn-other",
        provider: OTHER_NODE_ID,
        authType: "apikey",
        name: "other",
        providerSpecificData: {},
      },
      providerId: OTHER_NODE_ID,
      nodeBaseUrl: OTHER_NODE_BASE_URL,
    });
    expectNoInferxFields(el);
  });
});
