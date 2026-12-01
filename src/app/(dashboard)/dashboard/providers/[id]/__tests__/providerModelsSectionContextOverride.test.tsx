// @vitest-environment jsdom
//
// Catalog models of native providers get the context-window override editor.
// The override is stored under the CANONICAL provider id (the key the chat
// pipeline's capability resolver and the PUT guard both use) — never under the
// storage alias — so a provider whose alias differs from its id ("kg" vs
// "kilo-gateway") must read and write under the id.

import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../components/ModelCompatPopover", () => ({ default: () => null }));
vi.mock("../components/CompatibleModelsSection", () => ({ default: () => null }));
vi.mock("../components/PassthroughModelsSection", () => ({ default: () => null }));
type ButtonStubProps = { children?: React.ReactNode; onClick?: () => void; disabled?: boolean };

vi.mock("@/shared/components", () => ({
  Button: ({ children, onClick, disabled }: ButtonStubProps) => (
    <button onClick={onClick} disabled={disabled}>
      {children}
    </button>
  ),
}));

const notifyError = vi.fn();
const notifySuccess = vi.fn();
vi.mock("@/store/notificationStore", () => ({
  useNotificationStore: () => ({ error: notifyError, success: notifySuccess }),
}));

import ProviderModelsSection, {
  type ProviderModelsSectionProps,
} from "../components/ProviderModelsSection";
import { useProviderContextOverrides } from "../hooks/useProviderContextOverrides";

const t = ((key: string) => key) as ProviderModelsSectionProps["t"];
const PROVIDER_ID = "kilo-gateway";
const STORAGE_ALIAS = "kg";
const MODEL_ID = "some-model";

function buildProps(overrides: Partial<ProviderModelsSectionProps> = {}) {
  return {
    providerId: PROVIDER_ID,
    providerAlias: STORAGE_ALIAS,
    providerStorageAlias: STORAGE_ALIAS,
    providerDisplayAlias: STORAGE_ALIAS,
    providerInfo: { name: "Kilo Gateway" },
    isCcCompatible: false,
    isAnthropicCompatible: false,
    isAnthropicProtocolCompatible: false,
    isManagedAvailableModelsProvider: false,
    compatibleSupportsModelImport: false,
    allowModelImport: true,
    models: [{ id: MODEL_ID, name: "Some Model", source: "system" }],
    modelMeta: { customModels: [], modelCompatOverrides: [] },
    modelAliases: {},
    syncedAvailableModels: [],
    compatibleFallbackModels: [],
    copied: null,
    onCopy: vi.fn(),
    onSetAlias: vi.fn().mockResolvedValue(undefined),
    onDeleteAlias: vi.fn().mockResolvedValue(undefined),
    fetchProviderModelMeta: vi.fn().mockResolvedValue(undefined),
    connections: [],
    selectedConnection: null,
    canImportModels: false,
    importingModels: false,
    handleImportModels: vi.fn().mockResolvedValue(undefined),
    isAutoSyncEnabled: false,
    togglingAutoSync: false,
    handleToggleAutoSync: vi.fn().mockResolvedValue(undefined),
    isAutoFetchModelsEnabled: false,
    togglingAutoFetchModels: false,
    handleToggleAutoFetchModels: vi.fn().mockResolvedValue(undefined),
    handleCompatibleImportWithProgress: vi.fn().mockResolvedValue(undefined),
    compatSavingModelId: null,
    togglingModelId: null,
    bulkVisibilityAction: null,
    clearingModels: false,
    modelFilter: "",
    testingModelId: null,
    modelTestStatus: {},
    onModelTestStatusChange: vi.fn(),
    testingAll: false,
    testProgress: null,
    autoHideFailed: false,
    visibilityFilter: "all",
    providerAliasEntries: [],
    setModelFilter: vi.fn(),
    setAutoHideFailed: vi.fn(),
    setVisibilityFilter: vi.fn(),
    saveModelCompatFlags: vi.fn().mockResolvedValue(undefined),
    handleToggleModelHidden: vi.fn().mockResolvedValue(undefined),
    handleBulkToggleModelHidden: vi.fn().mockResolvedValue(undefined),
    handleClearAllModels: vi.fn().mockResolvedValue(undefined),
    onTestModel: vi.fn().mockResolvedValue(undefined),
    handleTestAll: vi.fn().mockResolvedValue(undefined),
    effectiveModelNormalize: () => false,
    effectiveModelPreserveDeveloper: () => false,
    effectiveModelHidden: () => false,
    getUpstreamHeadersRecordForModel: () => ({}),
    t,
    ...overrides,
  } as ProviderModelsSectionProps;
}

type FetchCall = { url: string; init?: RequestInit };
let calls: FetchCall[] = [];
let stored: Array<{ modelId: string; contextWindowOverride: number }> = [];

const roots: Array<{ root: ReturnType<typeof createRoot>; el: HTMLDivElement }> = [];

async function render(props: ProviderModelsSectionProps) {
  const el = document.createElement("div");
  document.body.appendChild(el);
  const root = createRoot(el);
  await act(async () => {
    root.render(<ProviderModelsSection {...props} />);
  });
  roots.push({ root, el });
  return el;
}

const setInputValue = (input: HTMLInputElement, value: string) => {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!;
  setter.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
};

const findEditButton = (el: HTMLElement) =>
  [...el.querySelectorAll("button")].find(
    (b) => b.getAttribute("title") === "contextWindowOverrideLabel"
  );

beforeEach(() => {
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  calls = [];
  stored = [{ modelId: MODEL_ID, contextWindowOverride: 750000 }];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url: String(url), init });
      if (init?.method === "PUT") {
        const body = JSON.parse(String(init.body));
        stored =
          body.contextWindowOverride == null
            ? []
            : [{ modelId: body.modelId, contextWindowOverride: body.contextWindowOverride }];
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      return new Response(JSON.stringify({ models: [], modelContextOverrides: stored }), {
        status: 200,
      });
    })
  );
});

afterEach(() => {
  for (const { root, el } of roots.splice(0)) {
    act(() => root.unmount());
    el.remove();
  }
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("ProviderModelsSection catalog context-window override", () => {
  it("reads the overrides under the canonical provider id and shows the badge", async () => {
    const el = await render(buildProps());
    const get = calls.find((c) => !c.init?.method || c.init.method === "GET");
    expect(get?.url).toBe(`/api/provider-models?provider=${PROVIDER_ID}`);
    expect(el.querySelector('[title="contextWindowOverrideHint"]')?.textContent).toContain(
      "750,000"
    );
  });

  it("saves via PUT with {provider, modelId, contextWindowOverride} under the provider id", async () => {
    const el = await render(buildProps());
    const edit = findEditButton(el)!;
    expect(edit).toBeDefined();
    act(() => edit.click());
    const input = el.querySelector(
      'input[aria-label="contextWindowOverrideLabel"]'
    ) as HTMLInputElement;
    await act(async () => setInputValue(input, "1000000"));
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });

    const put = calls.find((c) => c.init?.method === "PUT");
    expect(put?.url).toBe("/api/provider-models");
    expect(JSON.parse(String(put?.init?.body))).toEqual({
      provider: PROVIDER_ID,
      modelId: MODEL_ID,
      contextWindowOverride: 1000000,
    });
    // Refreshed from the server after the save.
    expect(el.querySelector('[title="contextWindowOverrideHint"]')?.textContent).toContain(
      "1,000,000"
    );
    expect(notifySuccess).toHaveBeenCalled();
  });

  it("turns invalid input into an error toast without a PUT", async () => {
    const el = await render(buildProps());
    act(() => findEditButton(el)!.click());
    const input = el.querySelector(
      'input[aria-label="contextWindowOverrideLabel"]'
    ) as HTMLInputElement;
    await act(async () => setInputValue(input, "abc"));
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(calls.some((c) => c.init?.method === "PUT")).toBe(false);
    expect(notifyError).toHaveBeenCalledWith("contextWindowOverrideInvalid");
  });

  it("does not fetch overrides for managed (compatible) providers", async () => {
    await render(buildProps({ isManagedAvailableModelsProvider: true }));
    expect(calls).toEqual([]);
  });

  it("rejects numeric overflow and non-safe integers without sending PUT or clearing stored override", async () => {
    const el = await render(buildProps());
    act(() => findEditButton(el)!.click());
    const input = el.querySelector(
      'input[aria-label="contextWindowOverrideLabel"]'
    ) as HTMLInputElement;

    for (const badValue of ["9".repeat(309), String(Number.MAX_SAFE_INTEGER + 1)]) {
      notifyError.mockClear();
      await act(async () => setInputValue(input, badValue));
      await act(async () => {
        input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      });
      expect(calls.some((c) => c.init?.method === "PUT")).toBe(false);
      expect(notifyError).toHaveBeenCalledWith("contextWindowOverrideInvalid");
      expect(stored).toEqual([{ modelId: MODEL_ID, contextWindowOverride: 750000 }]);
      const stillOpen = el.querySelector(
        'input[aria-label="contextWindowOverrideLabel"]'
      ) as HTMLInputElement | null;
      expect(stillOpen).not.toBeNull();
      expect(stillOpen!.value).toBe(badValue);
    }
  });

  it("preserves the editor open state and draft when PUT fails with HTTP 500", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        calls.push({ url: String(url), init });
        if (init?.method === "PUT") {
          return new Response(JSON.stringify({ error: { message: "Database locked" } }), {
            status: 500,
          });
        }
        return new Response(JSON.stringify({ models: [], modelContextOverrides: stored }), {
          status: 200,
        });
      })
    );

    const el = await render(buildProps());
    act(() => findEditButton(el)!.click());
    const input = el.querySelector(
      'input[aria-label="contextWindowOverrideLabel"]'
    ) as HTMLInputElement;
    await act(async () => setInputValue(input, "2000000"));
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });

    expect(notifyError).toHaveBeenCalled();
    expect(notifySuccess).not.toHaveBeenCalled();
    const stillOpen = el.querySelector(
      'input[aria-label="contextWindowOverrideLabel"]'
    ) as HTMLInputElement | null;
    expect(stillOpen).not.toBeNull();
    expect(stillOpen!.value).toBe("2000000");
  });

  it("preserves the editor open state and draft when PUT rejects with a network error", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        calls.push({ url: String(url), init });
        if (init?.method === "PUT") {
          throw new Error("network down");
        }
        return new Response(JSON.stringify({ models: [], modelContextOverrides: stored }), {
          status: 200,
        });
      })
    );

    const el = await render(buildProps());
    act(() => findEditButton(el)!.click());
    const input = el.querySelector(
      'input[aria-label="contextWindowOverrideLabel"]'
    ) as HTMLInputElement;
    await act(async () => setInputValue(input, "1500000"));
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });

    expect(notifyError).toHaveBeenCalledWith("network down");
    const stillOpen = el.querySelector(
      'input[aria-label="contextWindowOverrideLabel"]'
    ) as HTMLInputElement | null;
    expect(stillOpen).not.toBeNull();
    expect(stillOpen!.value).toBe("1500000");
  });

  it("disables editing while initial GET is pending and enables with loaded override once resolved", async () => {
    let resolveGet!: (res: Response) => void;
    const pendingGet = new Promise<Response>((resolve) => {
      resolveGet = resolve;
    });
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string, init?: RequestInit) => {
        calls.push({ url: String(url), init });
        if (!init?.method || init.method === "GET") {
          return pendingGet;
        }
        return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }));
      })
    );

    const el = await render(buildProps());
    const editWhileLoading = findEditButton(el)!;
    expect(editWhileLoading).toBeDefined();
    expect(editWhileLoading.disabled).toBe(true);

    // Attempting to click the disabled edit button must not open a blank draft or send PUT.
    act(() => editWhileLoading.click());
    expect(el.querySelector('input[aria-label="contextWindowOverrideLabel"]')).toBeNull();
    expect(calls.some((c) => c.init?.method === "PUT")).toBe(false);

    // Resolve the initial GET with the stored override (750,000).
    await act(async () => {
      resolveGet(
        new Response(JSON.stringify({ models: [], modelContextOverrides: stored }), { status: 200 })
      );
      await pendingGet;
    });

    expect(el.querySelector('[title="contextWindowOverrideHint"]')?.textContent).toContain(
      "750,000"
    );
    const editAfterLoad = findEditButton(el)!;
    expect(editAfterLoad.disabled).toBe(false);

    act(() => editAfterLoad.click());
    const input = el.querySelector(
      'input[aria-label="contextWindowOverrideLabel"]'
    ) as HTMLInputElement;
    expect(input).not.toBeNull();
    expect(input.value).toBe("750000");
  });

  it("keeps editing disabled and sends zero PUTs when initial GET fails (HTTP 500, network error, or malformed body)", async () => {
    const failureModes: Array<() => Promise<Response>> = [
      async () => new Response(JSON.stringify({ error: "server error" }), { status: 500 }),
      async () => {
        throw new Error("connection refused");
      },
      async () => new Response(JSON.stringify({ models: [] }), { status: 200 }),
    ];

    for (const failGet of failureModes) {
      calls = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string, init?: RequestInit) => {
          calls.push({ url: String(url), init });
          if (!init?.method || init.method === "GET") {
            return failGet();
          }
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        })
      );

      const el = await render(buildProps());
      const edit = findEditButton(el)!;
      expect(edit).toBeDefined();
      expect(edit.disabled).toBe(true);

      act(() => edit.click());
      expect(el.querySelector('input[aria-label="contextWindowOverrideLabel"]')).toBeNull();
      expect(calls.some((c) => c.init?.method === "PUT")).toBe(false);
    }
  });

  it("closes cleanly without sending a destructive null PUT when submitting blank with no existing override", async () => {
    stored = [];
    const el = await render(buildProps());
    const edit = findEditButton(el)!;
    expect(edit.disabled).toBe(false);

    act(() => edit.click());
    const input = el.querySelector(
      'input[aria-label="contextWindowOverrideLabel"]'
    ) as HTMLInputElement;
    expect(input).not.toBeNull();
    expect(input.value).toBe("");

    await act(async () => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });

    expect(calls.some((c) => c.init?.method === "PUT")).toBe(false);
    expect(el.querySelector('input[aria-label="contextWindowOverrideLabel"]')).toBeNull();
  });

  it("refuses saveContextWindowOverride while loading/error and derives loading synchronously on providerKey switch", async () => {
    let resolveSecond!: (res: Response) => void;
    const secondGet = new Promise<Response>((resolve) => {
      resolveSecond = resolve;
    });
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string, init?: RequestInit) => {
        calls.push({ url: String(url), init });
        if (String(url).includes("provider=provider-b")) {
          return secondGet;
        }
        if (String(url).includes("provider=provider-err")) {
          return Promise.resolve(new Response(JSON.stringify({ error: "boom" }), { status: 500 }));
        }
        return Promise.resolve(
          new Response(
            JSON.stringify({
              models: [],
              modelContextOverrides: [{ modelId: MODEL_ID, contextWindowOverride: 400000 }],
            }),
            { status: 200 }
          )
        );
      })
    );

    let latestHook!: ReturnType<typeof useProviderContextOverrides>;
    const handleSnapshot = (hook: ReturnType<typeof useProviderContextOverrides>) => {
      latestHook = hook;
    };
    function HookProbe({
      providerKey,
      onSnapshot,
    }: {
      providerKey: string;
      onSnapshot: (hook: ReturnType<typeof useProviderContextOverrides>) => void;
    }) {
      const hook = useProviderContextOverrides(providerKey, t);
      React.useEffect(() => {
        onSnapshot(hook);
      }, [hook, onSnapshot]);
      return <span data-status={`${providerKey}:${hook.contextOverridesStatus}`} />;
    }

    const el = document.createElement("div");
    document.body.appendChild(el);
    const root = createRoot(el);
    roots.push({ root, el });

    // 1. Error state refuses PUT and shows error toast.
    await act(async () => {
      root.render(<HookProbe providerKey="provider-err" onSnapshot={handleSnapshot} />);
    });
    expect(latestHook.contextOverridesStatus).toBe("error");
    expect(latestHook.contextOverridesLoaded).toBe(false);
    let saveResult = true;
    await act(async () => {
      saveResult = await latestHook.saveContextWindowOverride(MODEL_ID, null);
    });
    expect(saveResult).toBe(false);
    expect(notifyError).toHaveBeenCalled();
    expect(calls.some((c) => c.init?.method === "PUT")).toBe(false);

    // 2. Load provider-a -> transitions to loaded.
    await act(async () => {
      root.render(<HookProbe providerKey="provider-a" onSnapshot={handleSnapshot} />);
    });
    expect(latestHook.contextOverridesStatus).toBe("loaded");
    expect(latestHook.contextOverrides[MODEL_ID]).toBe(400000);

    // 3. Switch to provider-b (GET still pending) -> synchronously derives loading & blocks PUT.
    notifyError.mockClear();
    await act(async () => {
      root.render(<HookProbe providerKey="provider-b" onSnapshot={handleSnapshot} />);
    });
    expect(el.querySelector("span")?.getAttribute("data-status")).toBe("provider-b:loading");
    expect(latestHook.contextOverridesLoaded).toBe(false);
    await act(async () => {
      saveResult = await latestHook.saveContextWindowOverride(MODEL_ID, null);
    });
    expect(saveResult).toBe(false);
    expect(notifyError).toHaveBeenCalled();
    expect(calls.some((c) => c.init?.method === "PUT")).toBe(false);

    // Resolve provider-b GET -> transitions to loaded with provider-b overrides.
    await act(async () => {
      resolveSecond(
        new Response(
          JSON.stringify({
            models: [],
            modelContextOverrides: [{ modelId: MODEL_ID, contextWindowOverride: 600000 }],
          }),
          { status: 200 }
        )
      );
      await secondGet;
    });
    expect(latestHook.contextOverridesStatus).toBe("loaded");
    expect(latestHook.contextOverrides[MODEL_ID]).toBe(600000);
  });
});
