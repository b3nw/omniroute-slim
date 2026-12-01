// @vitest-environment jsdom
//
// Per-provider "Hide new models by default" toggle (ProviderModelsSection +
// useProviderDefaultHiddenModels) and the import-handler alias guard for
// hidden imports (useModelImportHandlers).

import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const notify = vi.hoisted(() => ({
  success: vi.fn(),
  error: vi.fn(),
  warning: vi.fn(),
  info: vi.fn(),
}));

vi.mock("@/store/notificationStore", () => ({ useNotificationStore: () => notify }));

vi.mock("@/app/(dashboard)/dashboard/providers/[id]/components/CompatibleModelsSection", () => ({
  default: () => <div data-testid="compatible-section" />,
}));
vi.mock("@/app/(dashboard)/dashboard/providers/[id]/components/PassthroughModelsSection", () => ({
  default: () => <div data-testid="passthrough-section" />,
}));
vi.mock("@/app/(dashboard)/dashboard/providers/[id]/components/ModelRow", () => ({
  default: () => <div data-testid="model-row" />,
  ModelVisibilityToolbar: () => <div data-testid="visibility-toolbar" />,
}));

import ProviderModelsSection, {
  type ProviderModelsSectionProps,
} from "@/app/(dashboard)/dashboard/providers/[id]/components/ProviderModelsSection";
import {
  useModelImportHandlers,
  type UseModelImportHandlersParams,
  type UseModelImportHandlersReturn,
} from "@/app/(dashboard)/dashboard/providers/[id]/hooks/useModelImportHandlers";
import { useProviderDefaultHiddenModels } from "@/app/(dashboard)/dashboard/providers/[id]/hooks/useProviderDefaultHiddenModels";

const TOGGLE_LABEL = "Hide new models by default";
const t = ((key: string) => key) as ProviderModelsSectionProps["t"];

function buildProps(
  overrides: Partial<ProviderModelsSectionProps> = {}
): ProviderModelsSectionProps {
  return {
    providerId: "kilocode",
    providerAlias: "kc",
    providerStorageAlias: "kc",
    providerDisplayAlias: "kc",
    providerInfo: { name: "Kilo Code" },
    isCcCompatible: false,
    isAnthropicCompatible: false,
    isAnthropicProtocolCompatible: false,
    isManagedAvailableModelsProvider: false,
    compatibleSupportsModelImport: true,
    allowModelImport: true,
    models: [{ id: "model-a" }],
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

const roots: Array<{ root: ReturnType<typeof createRoot>; el: HTMLDivElement }> = [];

async function renderSection(props: ProviderModelsSectionProps) {
  const el = document.createElement("div");
  document.body.appendChild(el);
  const root = createRoot(el);
  await act(async () => {
    root.render(<ProviderModelsSection {...props} />);
  });
  roots.push({ root, el });
  return el;
}

function findToggle(el: HTMLElement): HTMLButtonElement | undefined {
  return Array.from(el.querySelectorAll("button")).find((button) =>
    button.textContent?.includes(TOGGLE_LABEL)
  );
}

function toggleIcon(button: HTMLButtonElement) {
  return button.querySelector(".material-symbols-outlined")?.textContent;
}

type SettingsState = { map: Record<string, boolean>; revision: number };
type FetchMock = ReturnType<typeof vi.fn>;

/** /api/settings mock: GET serves the state; PATCH answers from `patchStatuses` in order. */
function mockSettingsApi(state: SettingsState, patchStatuses: number[] = [200]): FetchMock {
  const statuses = [...patchStatuses];
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    if (url !== "/api/settings") throw new Error(`unexpected fetch ${url}`);
    if (init?.method === "PATCH") {
      const status = statuses.shift() ?? 200;
      if (status === 200) {
        const body = JSON.parse(String(init.body));
        state.map = body.providerDefaultHiddenModels;
        state.revision += 1;
      } else {
        state.revision += 1; // a concurrent writer landed first
      }
      return new Response(JSON.stringify({}), { status });
    }
    return Response.json({
      providerDefaultHiddenModels: state.map,
      settingsRevision: state.revision,
    });
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function patchBodies(fetchMock: FetchMock) {
  return fetchMock.mock.calls
    .filter(([, init]) => (init as RequestInit | undefined)?.method === "PATCH")
    .map(([, init]) => JSON.parse(String((init as RequestInit).body)));
}

beforeEach(() => {
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  vi.clearAllMocks();
});

afterEach(() => {
  for (const { root, el } of roots.splice(0)) {
    act(() => root.unmount());
    el.remove();
  }
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("ProviderModelsSection — default-hidden toggle placement", () => {
  const cases: Array<[string, Partial<ProviderModelsSectionProps>]> = [
    ["standard provider with models", {}],
    ["standard provider with zero models", { models: [] }],
    ["standard provider without model import", { allowModelImport: false }],
    ["standard provider without import and zero models", { allowModelImport: false, models: [] }],
    ["passthrough provider", { providerInfo: { name: "Kilo Code", passthroughModels: true } }],
    [
      "passthrough provider without model import",
      { providerInfo: { name: "Kilo Code", passthroughModels: true }, allowModelImport: false },
    ],
    [
      "compatible provider",
      { providerId: "openai-compatible-chat-ui-test", isManagedAvailableModelsProvider: true },
    ],
  ];

  it.each(cases)("renders for a %s even before any connection exists", async (_name, overrides) => {
    mockSettingsApi({ map: {}, revision: 0 });
    const el = await renderSection(buildProps(overrides));
    const toggle = findToggle(el);
    expect(toggle).toBeDefined();
    expect(toggle?.getAttribute("title")).toBe(
      "Automatically mark newly discovered models as hidden for this provider"
    );
    expect(toggleIcon(toggle!)).toBe("toggle_off");
  });

  it("reflects a persisted alias key for the canonical provider", async () => {
    const fetchMock = mockSettingsApi({ map: { kc: true }, revision: 4 });
    const el = await renderSection(buildProps());
    expect(fetchMock).toHaveBeenCalledWith("/api/settings", { cache: "no-store" });
    expect(toggleIcon(findToggle(el)!)).toBe("toggle_on");
  });
});

describe("useProviderDefaultHiddenModels — persistence", () => {
  it("PATCHes the canonical key with expectedRevision and toasts success", async () => {
    const state = { map: { other: true }, revision: 7 };
    const fetchMock = mockSettingsApi(state);
    const el = await renderSection(buildProps({ providerId: "kc" }));
    const toggle = findToggle(el)!;

    await act(async () => toggle.click());

    expect(patchBodies(fetchMock)).toEqual([
      { providerDefaultHiddenModels: { other: true, kilocode: true }, expectedRevision: 7 },
    ]);
    expect(toggleIcon(toggle)).toBe("toggle_on");
    expect(notify.success).toHaveBeenCalledWith(
      "New models will be hidden by default for this provider"
    );
    expect(notify.error).not.toHaveBeenCalled();
  });

  it("re-fetches once and retries after a 409 revision conflict", async () => {
    const state = { map: {}, revision: 1 };
    const fetchMock = mockSettingsApi(state, [409, 200]);
    const el = await renderSection(buildProps());
    const toggle = findToggle(el)!;

    await act(async () => toggle.click());

    const bodies = patchBodies(fetchMock);
    expect(bodies.map((body) => body.expectedRevision)).toEqual([1, 2]);
    expect(bodies[1].providerDefaultHiddenModels).toEqual({ kilocode: true });
    expect(state.map).toEqual({ kilocode: true });
    expect(toggleIcon(toggle)).toBe("toggle_on");
    expect(notify.success).toHaveBeenCalledTimes(1);
  });

  it("reverts the optimistic state and toasts an error when the retry also conflicts", async () => {
    const fetchMock = mockSettingsApi({ map: {}, revision: 1 }, [409, 409]);
    const el = await renderSection(buildProps());
    const toggle = findToggle(el)!;

    await act(async () => toggle.click());

    expect(patchBodies(fetchMock)).toHaveLength(2);
    expect(toggleIcon(toggle)).toBe("toggle_off");
    expect(notify.error).toHaveBeenCalledWith("Failed to update default hidden setting");
    expect(notify.success).not.toHaveBeenCalled();
  });

  it("disabling drops the canonical, alias and raw keys", async () => {
    const fetchMock = mockSettingsApi({
      map: { kilocode: true, kc: true, other: true },
      revision: 2,
    });
    const el = await renderSection(buildProps());
    const toggle = findToggle(el)!;
    expect(toggleIcon(toggle)).toBe("toggle_on");

    await act(async () => toggle.click());

    expect(patchBodies(fetchMock)).toEqual([
      { providerDefaultHiddenModels: { other: true }, expectedRevision: 2 },
    ]);
    expect(toggleIcon(toggle)).toBe("toggle_off");
    expect(notify.success).toHaveBeenCalledWith(
      "New models will be visible by default for this provider"
    );
  });
});

describe("default-hidden toggle — semantics and loading guard", () => {
  /** /api/settings mock whose GETs stay pending until `release()` resolves them all. */
  function mockPendingSettingsApi(map: Record<string, boolean>) {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url !== "/api/settings") throw new Error(`unexpected fetch ${url}`);
      if (init?.method === "PATCH") return new Response(JSON.stringify({}), { status: 200 });
      await gate;
      return Response.json({ providerDefaultHiddenModels: map, settingsRevision: 3 });
    });
    vi.stubGlobal("fetch", fetchMock);
    return { fetchMock, release: async () => act(async () => release()) };
  }

  it("is a non-submit button exposing its pressed state", async () => {
    mockSettingsApi({ map: { kilocode: true }, revision: 0 });
    const el = await renderSection(buildProps());
    const toggle = findToggle(el)!;
    expect(toggle.getAttribute("type")).toBe("button");
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    expect(toggle.disabled).toBe(false);

    await act(async () => toggle.click());
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
  });

  it("stays disabled and ignores clicks until the initial settings load settles", async () => {
    const { fetchMock, release } = mockPendingSettingsApi({ kilocode: true });
    const el = await renderSection(buildProps());
    const toggle = findToggle(el)!;
    expect(toggle.disabled).toBe(true);
    expect(toggle.getAttribute("aria-pressed")).toBe("false");

    await act(async () => toggle.click());
    expect(patchBodies(fetchMock)).toEqual([]);

    await release();
    expect(toggle.disabled).toBe(false);
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
  });

  it("re-enables after a failed initial load and keeps the toggle off", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({}), { status: 500 }))
    );
    const el = await renderSection(buildProps());
    const toggle = findToggle(el)!;
    expect(toggle.disabled).toBe(false);
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
  });

  it("resets to off and loading when the provider changes", async () => {
    mockSettingsApi({ map: { kilocode: true }, revision: 0 });
    const el = document.createElement("div");
    document.body.appendChild(el);
    const root = createRoot(el);
    roots.push({ root, el });
    await act(async () => root.render(<ProviderModelsSection {...buildProps()} />));
    expect(findToggle(el)!.getAttribute("aria-pressed")).toBe("true");

    const { release } = mockPendingSettingsApi({ kilocode: true });
    await act(async () =>
      root.render(<ProviderModelsSection {...buildProps({ providerId: "openrouter" })} />)
    );
    const toggle = findToggle(el)!;
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    expect(toggle.disabled).toBe(true);

    await release();
    expect(toggle.disabled).toBe(false);
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
  });

  it("the hook's toggle is a no-op while loading even when called directly", async () => {
    const { fetchMock, release } = mockPendingSettingsApi({});
    let latest: ReturnType<typeof useProviderDefaultHiddenModels> | null = null;
    const get = () => latest!;
    function Harness() {
      const result = useProviderDefaultHiddenModels("kilocode", t);
      React.useEffect(() => {
        latest = result;
      });
      return null;
    }
    const el = document.createElement("div");
    document.body.appendChild(el);
    const root = createRoot(el);
    roots.push({ root, el });
    await act(async () => root.render(<Harness />));
    expect(get().isLoading).toBe(true);

    await act(async () => get().toggleDefaultHidden());
    expect(patchBodies(fetchMock)).toEqual([]);
    expect(get().isEnabled).toBe(false);

    await release();
    expect(get().isLoading).toBe(false);
    await act(async () => get().toggleDefaultHidden());
    expect(patchBodies(fetchMock)).toEqual([
      { providerDefaultHiddenModels: { kilocode: true }, expectedRevision: 3 },
    ]);
  });
});

describe("useModelImportHandlers — hidden imports skip alias creation", () => {
  function renderImportHook(params: UseModelImportHandlersParams) {
    let latest: UseModelImportHandlersReturn | null = null;
    function Wrapper() {
      const result = useModelImportHandlers(params);
      React.useEffect(() => {
        latest = result;
      });
      return null;
    }
    const el = document.createElement("div");
    document.body.appendChild(el);
    const root = createRoot(el);
    act(() => root.render(<Wrapper />));
    roots.push({ root, el });
    return () => latest!;
  }

  it("aliases visible imports only", async () => {
    // The post-import page reload is scheduled with a 2s timer; keep it from firing.
    const realSetTimeout = globalThis.setTimeout;
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((
      fn: (...args: unknown[]) => void,
      ms?: number
    ) => (ms === 2000 ? 0 : realSetTimeout(fn, ms))) as unknown as typeof setTimeout);

    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.startsWith("/api/providers/conn-1/models")) {
        return Response.json({
          models: [{ id: "vendor/hidden-new" }, { id: "vendor/visible-new" }],
        });
      }
      if (url === "/api/provider-models") {
        const { modelId } = JSON.parse(String(init?.body));
        return Response.json({
          model: { id: modelId, ...(modelId === "vendor/hidden-new" ? { isHidden: true } : {}) },
        });
      }
      throw new Error(`unexpected fetch ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const handleSetAlias = vi.fn().mockResolvedValue(undefined);
    const importT = Object.assign((key: string) => key, { has: () => false });
    const get = renderImportHook({
      providerId: "kilocode",
      models: [],
      modelMeta: { customModels: [] },
      modelAliases: {},
      connections: [{ id: "conn-1", isActive: true }],
      isFreeNoAuth: false,
      handleSetAlias,
      fetchAliases: vi.fn().mockResolvedValue(undefined),
      fetchProviderModelMeta: vi.fn().mockResolvedValue(undefined),
      fetchConnections: vi.fn().mockResolvedValue(undefined),
      notify,
      t: importT,
      providerStorageAlias: "kc",
    });

    await act(async () => get().handleImportModels());

    const posted = fetchMock.mock.calls.filter(([url]) => url === "/api/provider-models");
    expect(posted).toHaveLength(2);
    expect(handleSetAlias).toHaveBeenCalledTimes(1);
    expect(handleSetAlias).toHaveBeenCalledWith("vendor/visible-new", "visible-new", "kc");
    expect(get().importProgress.importedCount).toBe(2);
  });
});
