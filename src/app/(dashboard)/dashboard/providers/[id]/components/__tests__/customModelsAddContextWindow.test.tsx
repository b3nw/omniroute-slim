// @vitest-environment jsdom
//
// Add-form context-window override: the custom-model ADD form must send
// contextWindowOverride in POST /api/provider-models when filled (previously only
// the EDIT form had the field — #4125), and must reject invalid input.
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { parseContextWindowOverrideInput } from "../ContextWindowOverrideEditor";

vi.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}));

const notifyError = vi.fn();
vi.mock("@/store/notificationStore", () => ({
  useNotificationStore: () => ({
    success: vi.fn(),
    error: notifyError,
    info: vi.fn(),
    warning: vi.fn(),
  }),
}));

type ButtonStubProps = { children?: React.ReactNode; onClick?: () => void; disabled?: boolean };

vi.mock("@/shared/components", () => ({
  Button: ({ children, onClick, disabled }: ButtonStubProps) => (
    <button onClick={onClick} disabled={disabled}>
      {children}
    </button>
  ),
}));

vi.mock("../ModelCompatPopover", () => ({ default: () => null }));

import CustomModelsSection from "../CustomModelsSection";

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!;
  setter.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("parseContextWindowOverrideInput", () => {
  it("blank → null/no error; positive int → value; junk → invalid", () => {
    expect(parseContextWindowOverrideInput("")).toEqual({ value: null, invalid: false });
    expect(parseContextWindowOverrideInput(" 1000000 ")).toEqual({
      value: 1_000_000,
      invalid: false,
    });
    expect(parseContextWindowOverrideInput(String(Number.MAX_SAFE_INTEGER))).toEqual({
      value: Number.MAX_SAFE_INTEGER,
      invalid: false,
    });
    expect(parseContextWindowOverrideInput("0")).toEqual({ value: null, invalid: true });
    expect(parseContextWindowOverrideInput("1e6")).toEqual({ value: null, invalid: true });
  });

  it("rejects numeric overflow (Infinity) and integers above MAX_SAFE_INTEGER", () => {
    expect(parseContextWindowOverrideInput("9".repeat(309))).toEqual({
      value: null,
      invalid: true,
    });
    expect(parseContextWindowOverrideInput(String(Number.MAX_SAFE_INTEGER + 1))).toEqual({
      value: null,
      invalid: true,
    });
    expect(parseContextWindowOverrideInput("9007199254740993")).toEqual({
      value: null,
      invalid: true,
    });
  });
});

describe("CustomModelsSection add form", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  const fetchMock = vi.fn();

  beforeEach(() => {
    (
      globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;
    notifyError.mockClear();
    fetchMock.mockReset();
    // GET on mount → empty list; POST → success.
    fetchMock.mockImplementation(async (_url: string, init?: RequestInit) => {
      if (init?.method === "POST") {
        return new Response(JSON.stringify({ model: { id: "m1" } }), { status: 200 });
      }
      return new Response(JSON.stringify({ models: [], modelCompatOverrides: [] }), {
        status: 200,
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  const findAddButton = () =>
    Array.from(container.querySelectorAll("button")).find((b) => b.textContent === "add")!;

  it("sends contextWindowOverride in the POST body when filled", async () => {
    await act(async () => {
      root.render(
        <CustomModelsSection
          providerId="qwen-cloud-token-plan"
          providerAlias="qct"
          onCopy={() => {}}
        />
      );
    });

    const idInput = container.querySelector<HTMLInputElement>("#custom-model-id")!;
    const ctxInput = container.querySelector<HTMLInputElement>("#custom-model-context-window");
    expect(ctxInput, "add form should render the context-window field").toBeTruthy();

    await act(async () => {
      setInputValue(idInput, "qwen3.8-max");
      setInputValue(ctxInput!, "1000000");
    });

    await act(async () => {
      findAddButton().click();
    });

    const postCall = fetchMock.mock.calls.find(([, init]) => init?.method === "POST");
    expect(postCall, "POST should have been sent").toBeTruthy();
    const sent = JSON.parse(String(postCall![1]!.body));
    expect(sent.contextWindowOverride).toBe(1_000_000);
    expect(sent.modelId).toBe("qwen3.8-max");

    // The field resets to blank after a successful add, like the other add-form fields.
    const ctxInputAfterAdd = container.querySelector<HTMLInputElement>(
      "#custom-model-context-window"
    );
    expect(ctxInputAfterAdd!.value).toBe("");
  });

  it("omits contextWindowOverride from the POST body when left blank", async () => {
    await act(async () => {
      root.render(<CustomModelsSection providerId="p" providerAlias="p" onCopy={() => {}} />);
    });
    const idInput = container.querySelector<HTMLInputElement>("#custom-model-id")!;
    await act(async () => setInputValue(idInput, "m1"));
    await act(async () => {
      findAddButton().click();
    });
    const postCall = fetchMock.mock.calls.find(([, init]) => init?.method === "POST");
    expect("contextWindowOverride" in JSON.parse(String(postCall![1]!.body))).toBe(false);
  });

  it("rejects an invalid context window before POSTing", async () => {
    await act(async () => {
      root.render(<CustomModelsSection providerId="p" providerAlias="p" onCopy={() => {}} />);
    });
    const idInput = container.querySelector<HTMLInputElement>("#custom-model-id")!;
    const ctxInput = container.querySelector<HTMLInputElement>("#custom-model-context-window")!;
    await act(async () => {
      setInputValue(idInput, "m1");
      setInputValue(ctxInput, "not-a-number");
    });
    await act(async () => {
      findAddButton().click();
    });
    expect(notifyError).toHaveBeenCalledWith("contextWindowOverrideInvalid");
    expect(fetchMock.mock.calls.find(([, init]) => init?.method === "POST")).toBeUndefined();
  });

  it("rejects numeric overflow and non-safe integers before POSTing", async () => {
    await act(async () => {
      root.render(<CustomModelsSection providerId="p" providerAlias="p" onCopy={() => {}} />);
    });
    const idInput = container.querySelector<HTMLInputElement>("#custom-model-id")!;
    const ctxInput = container.querySelector<HTMLInputElement>("#custom-model-context-window")!;
    for (const badValue of ["9".repeat(309), String(Number.MAX_SAFE_INTEGER + 1)]) {
      notifyError.mockClear();
      await act(async () => {
        setInputValue(idInput, "m1");
        setInputValue(ctxInput, badValue);
      });
      await act(async () => {
        findAddButton().click();
      });
      expect(notifyError).toHaveBeenCalledWith("contextWindowOverrideInvalid");
      expect(fetchMock.mock.calls.find(([, init]) => init?.method === "POST")).toBeUndefined();
    }
  });
});
