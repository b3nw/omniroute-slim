// @vitest-environment jsdom
//
// Bidirectional synchronization regression tests for context-window overrides:
//  - Adding, editing, clearing, or resetting a custom model in CustomModelsSection
//    must refresh catalog rows in ProviderModelsSection (useProviderContextOverrides).
//  - Editing or clearing an override inline in ProviderModelsSection must refresh
//    modelMeta (fetchProviderModelMeta) and CustomModelsSection badges/edit seeds.
//  - Updating modelMeta (as produced by useProviderModels.fetchProviderModelMeta)
//    must keep ProviderModelsSection catalog badges in sync.

import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}));

vi.mock("../components/ModelCompatPopover", () => ({ default: () => null }));
vi.mock("../components/CompatibleModelsSection", () => ({ default: () => null }));
vi.mock("../components/PassthroughModelsSection", () => ({ default: () => null }));

type ButtonStubProps = {
  children?: React.ReactNode;
  onClick?: () => void;
  disabled?: boolean;
};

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
  useNotificationStore: () => ({
    error: notifyError,
    success: notifySuccess,
    info: vi.fn(),
    warning: vi.fn(),
  }),
}));

import ProviderModelsSection, {
  type ProviderModelsSectionProps,
} from "../components/ProviderModelsSection";
import CustomModelsSection from "../components/CustomModelsSection";
import { useProviderModels } from "../hooks/useProviderModels";

const t = ((key: string) => key) as ProviderModelsSectionProps["t"];
const PROVIDER_ID = "kilo-gateway";
const STORAGE_ALIAS = "kg";

interface StoredCustomModel {
  id: string;
  name: string;
  source: string;
  apiFormat: string;
  supportedEndpoints: string[];
  supportsVision?: boolean;
  isFree?: boolean;
}

let customModelsStore: StoredCustomModel[] = [];
let overridesStore: Map<string, number> = new Map();
let syncedModelIdsStore: string[] = [];
let putBodies: Array<Record<string, unknown>> = [];
let deferProviderModelsGet: (() => Promise<void>) | null = null;

const setInputValue = (input: HTMLInputElement, value: string) => {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!;
  setter.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
};

function buildModelsSectionProps(
  overrides: Partial<ProviderModelsSectionProps> = {}
): ProviderModelsSectionProps {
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
    models: [],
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

/** Mirrors ProviderDetailPageClient's wiring between useProviderModels, ProviderModelsSection, and CustomModelsSection. */
function ProviderPageSyncHarness({
  onMetaSnapshot,
}: {
  onMetaSnapshot?: (meta: ReturnType<typeof useProviderModels>["modelMeta"]) => void;
}) {
  const { modelMeta, fetchProviderModelMeta } = useProviderModels(PROVIDER_ID, false);
  React.useEffect(() => {
    void fetchProviderModelMeta();
  }, [fetchProviderModelMeta]);
  React.useEffect(() => {
    onMetaSnapshot?.(modelMeta);
  }, [modelMeta, onMetaSnapshot]);

  const mergedModels = React.useMemo(() => {
    const byId = new Map<string, { id: string; name?: string; source?: string }>();
    byId.set("catalog-base", { id: "catalog-base", name: "Catalog Base", source: "system" });
    for (const cm of modelMeta.customModels) {
      if (cm.id) {
        byId.set(cm.id, { id: cm.id, name: cm.name || cm.id, source: "custom" });
      }
    }
    return [...byId.values()];
  }, [modelMeta.customModels]);

  return (
    <div>
      <section data-testid="catalog-section">
        <ProviderModelsSection
          {...buildModelsSectionProps({
            models: mergedModels,
            modelMeta,
            fetchProviderModelMeta,
          })}
        />
      </section>
      <section data-testid="custom-section">
        <CustomModelsSection
          providerId={PROVIDER_ID}
          providerAlias={STORAGE_ALIAS}
          onCopy={() => {}}
          onModelsChanged={fetchProviderModelMeta}
          syncedModelIds={syncedModelIdsStore}
        />
      </section>
    </div>
  );
}

const roots: Array<{ root: ReturnType<typeof createRoot>; el: HTMLDivElement }> = [];

async function renderNode(node: React.ReactNode) {
  const el = document.createElement("div");
  document.body.appendChild(el);
  const root = createRoot(el);
  await act(async () => {
    root.render(node);
  });
  roots.push({ root, el });
  return { el, root };
}

function installStatefulApiMock() {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith("/api/synced-available-models")) {
        return new Response(JSON.stringify({ models: syncedModelIdsStore.map((id) => ({ id })) }), {
          status: 200,
        });
      }
      if (url.startsWith("/api/provider-models")) {
        const method = init?.method || "GET";
        if (method === "POST") {
          const body = JSON.parse(String(init?.body));
          const existing = customModelsStore.find((m) => m.id === body.modelId);
          if (!existing) {
            customModelsStore.push({
              id: body.modelId,
              name: body.modelName || body.modelId,
              source: "manual",
              apiFormat: body.apiFormat || "chat-completions",
              supportedEndpoints: body.supportedEndpoints || ["chat"],
            });
          }
          if (typeof body.contextWindowOverride === "number") {
            overridesStore.set(body.modelId, body.contextWindowOverride);
          }
          return new Response(JSON.stringify({ model: { id: body.modelId } }), { status: 200 });
        }
        if (method === "PUT") {
          const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
          putBodies.push(body);
          const modelId = String(body.modelId);
          const existing = customModelsStore.find((m) => m.id === modelId);
          if (existing) {
            if ("supportsVision" in body) {
              existing.supportsVision = body.supportsVision === true;
            }
            if ("isFree" in body) {
              existing.isFree = body.isFree === true;
            }
          }
          if ("contextWindowOverride" in body) {
            if (body.contextWindowOverride == null) {
              overridesStore.delete(modelId);
            } else {
              overridesStore.set(modelId, Number(body.contextWindowOverride));
            }
          }
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        if (method === "DELETE") {
          const parsed = new URL(url, "http://localhost");
          const modelId = parsed.searchParams.get("model");
          const resetOverride = parsed.searchParams.get("resetOverride") === "true";
          if (modelId) {
            customModelsStore = customModelsStore.filter((m) => m.id !== modelId);
            if (resetOverride) {
              overridesStore.delete(modelId);
            }
          }
          return new Response(JSON.stringify({ removed: true }), { status: 200 });
        }
        // GET
        if (deferProviderModelsGet) {
          await deferProviderModelsGet();
        }
        const modelsWithContext = customModelsStore.map((m) => {
          const override = overridesStore.get(m.id);
          return override != null
            ? { ...m, contextWindowOverride: override, contextWindowOverrideSource: "manual" }
            : m;
        });
        const modelContextOverrides = [...overridesStore.entries()].map(
          ([modelId, contextWindowOverride]) => ({
            modelId,
            contextWindowOverride,
            contextWindowOverrideSource: "manual",
          })
        );
        return new Response(
          JSON.stringify({
            models: modelsWithContext,
            modelCompatOverrides: [],
            modelContextOverrides,
          }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({}), { status: 404 });
    })
  );
}

const findCatalogRow = (el: HTMLElement, modelId: string) => {
  const catalog = el.querySelector('[data-testid="catalog-section"]')!;
  const code = [...catalog.querySelectorAll("code")].find(
    (c) => c.textContent === `${STORAGE_ALIAS}/${modelId}`
  );
  return code?.closest("div.rounded-lg") as HTMLElement | null;
};

beforeEach(() => {
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  customModelsStore = [];
  overridesStore = new Map();
  syncedModelIdsStore = [];
  putBodies = [];
  deferProviderModelsGet = null;
  installStatefulApiMock();
});

afterEach(() => {
  for (const { root, el } of roots.splice(0)) {
    act(() => root.unmount());
    el.remove();
  }
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("ProviderModelsSection <-> CustomModelsSection context-window override sync", () => {
  it("reflects custom-model add, edit, and clear in ProviderModelsSection catalog rows", async () => {
    const { el } = await renderNode(<ProviderPageSyncHarness />);
    const customSection = el.querySelector('[data-testid="custom-section"]') as HTMLElement;

    // 1. Add a custom model with a 512,000 context window in CustomModelsSection.
    const idInput = customSection.querySelector<HTMLInputElement>("#custom-model-id")!;
    const ctxInput = customSection.querySelector<HTMLInputElement>("#custom-model-context-window")!;
    const addBtn = [...customSection.querySelectorAll("button")].find(
      (b) => b.textContent === "add"
    )!;

    await act(async () => {
      setInputValue(idInput, "custom-ctx-model");
      setInputValue(ctxInput, "512000");
    });
    await act(async () => {
      addBtn.click();
    });

    // Catalog row should immediately show the 512,000 badge and seed its inline editor with 512000.
    const rowAfterAdd = findCatalogRow(el, "custom-ctx-model");
    expect(rowAfterAdd).not.toBeNull();
    expect(
      rowAfterAdd!.querySelector('[title="contextWindowOverrideHint"]')?.textContent
    ).toContain("512,000");

    // 2. Edit the custom model in CustomModelsSection to 1,000,000.
    const customEditBtn = [...customSection.querySelectorAll("button")].find(
      (b) => b.getAttribute("title") === "edit"
    )!;
    await act(async () => {
      customEditBtn.click();
    });
    const customEditCtxInput = customSection.querySelector<HTMLInputElement>(
      'input[title="contextWindowOverrideHint"]:not(#custom-model-context-window)'
    )!;
    expect(customEditCtxInput.value).toBe("512000");
    await act(async () => {
      setInputValue(customEditCtxInput, "1000000");
    });
    const customSaveBtn = [...customSection.querySelectorAll("button")].find(
      (b) => b.textContent === "save"
    )!;
    await act(async () => {
      customSaveBtn.click();
    });

    const rowAfterEdit = findCatalogRow(el, "custom-ctx-model")!;
    expect(
      rowAfterEdit.querySelector('[title="contextWindowOverrideHint"]')?.textContent
    ).toContain("1,000,000");

    // Inline editor in catalog row must also seed with 1000000 (not stale 512000).
    const catalogPencil = [...rowAfterEdit.querySelectorAll("button")].find(
      (b) => b.getAttribute("title") === "contextWindowOverrideLabel"
    )!;
    act(() => catalogPencil.click());
    const catalogInput = rowAfterEdit.querySelector<HTMLInputElement>(
      'input[aria-label="contextWindowOverrideLabel"]'
    )!;
    expect(catalogInput.value).toBe("1000000");
    act(() => {
      catalogInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });

    // 3. Clear the override in CustomModelsSection.
    const customEditBtn2 = [...customSection.querySelectorAll("button")].find(
      (b) => b.getAttribute("title") === "edit"
    )!;
    await act(async () => {
      customEditBtn2.click();
    });
    const customEditCtxInput2 = customSection.querySelector<HTMLInputElement>(
      'input[title="contextWindowOverrideHint"]:not(#custom-model-context-window)'
    )!;
    await act(async () => {
      setInputValue(customEditCtxInput2, "");
    });
    const customSaveBtn2 = [...customSection.querySelectorAll("button")].find(
      (b) => b.textContent === "save"
    )!;
    await act(async () => {
      customSaveBtn2.click();
    });

    const rowAfterClear = findCatalogRow(el, "custom-ctx-model")!;
    expect(rowAfterClear.querySelector('[title="contextWindowOverrideHint"]')).toBeNull();
  });

  it("reflects reset-to-upstream-defaults in CustomModelsSection on catalog rows", async () => {
    customModelsStore = [
      {
        id: "catalog-base",
        name: "Catalog Base",
        source: "manual",
        apiFormat: "chat-completions",
        supportedEndpoints: ["chat"],
      },
    ];
    overridesStore.set("catalog-base", 400000);
    syncedModelIdsStore = ["catalog-base"];

    const { el } = await renderNode(<ProviderPageSyncHarness />);
    const customSection = el.querySelector('[data-testid="custom-section"]') as HTMLElement;

    expect(
      findCatalogRow(el, "catalog-base")!.querySelector('[title="contextWindowOverrideHint"]')
        ?.textContent
    ).toContain("400,000");

    const resetBtn = [...customSection.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("restart_alt")
    )!;
    expect(resetBtn).toBeDefined();
    await act(async () => {
      resetBtn.click();
    });

    expect(
      findCatalogRow(el, "catalog-base")!.querySelector('span[title="contextWindowOverrideHint"]')
    ).toBeNull();
  });

  it("reflects inline edits and clears from ProviderModelsSection in CustomModelsSection and modelMeta", async () => {
    customModelsStore = [
      {
        id: "shared-model",
        name: "Shared Model",
        source: "manual",
        apiFormat: "chat-completions",
        supportedEndpoints: ["chat"],
      },
    ];
    overridesStore.set("shared-model", 256000);

    let latestMeta: ReturnType<typeof useProviderModels>["modelMeta"] | null = null;
    const { el } = await renderNode(
      <ProviderPageSyncHarness onMetaSnapshot={(meta) => (latestMeta = meta)} />
    );
    const customSection = el.querySelector('[data-testid="custom-section"]') as HTMLElement;

    // Initial state: both sections show 256,000.
    expect(
      customSection.querySelector('span[title="contextWindowOverrideHint"]')?.textContent
    ).toContain("256,000");

    // Edit inline in ProviderModelsSection to 2,000,000.
    const catalogRow = findCatalogRow(el, "shared-model")!;
    const catalogPencil = [...catalogRow.querySelectorAll("button")].find(
      (b) => b.getAttribute("title") === "contextWindowOverrideLabel"
    )!;
    act(() => catalogPencil.click());
    const catalogInput = catalogRow.querySelector<HTMLInputElement>(
      'input[aria-label="contextWindowOverrideLabel"]'
    )!;
    await act(async () => setInputValue(catalogInput, "2000000"));
    await act(async () => {
      catalogInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });

    // CustomModelsSection badge, edit seed, AND modelMeta must all reflect 2,000,000.
    expect(
      customSection.querySelector('span[title="contextWindowOverrideHint"]')?.textContent
    ).toContain("2,000,000");
    expect(
      latestMeta?.customModels.find((m) => m.id === "shared-model")?.contextWindowOverride
    ).toBe(2000000);

    const customEditBtn = [...customSection.querySelectorAll("button")].find(
      (b) => b.getAttribute("title") === "edit"
    )!;
    await act(async () => customEditBtn.click());
    const customEditInput = customSection.querySelector<HTMLInputElement>(
      'input[title="contextWindowOverrideHint"]:not(#custom-model-context-window)'
    )!;
    expect(customEditInput.value).toBe("2000000");
    const customCancelBtn = [...customSection.querySelectorAll("button")].find(
      (b) => b.textContent === "cancel"
    )!;
    await act(async () => customCancelBtn.click());

    // Clear inline in ProviderModelsSection.
    const catalogPencil2 = [...findCatalogRow(el, "shared-model")!.querySelectorAll("button")].find(
      (b) => b.getAttribute("title") === "contextWindowOverrideLabel"
    )!;
    act(() => catalogPencil2.click());
    const catalogInput2 = findCatalogRow(el, "shared-model")!.querySelector<HTMLInputElement>(
      'input[aria-label="contextWindowOverrideLabel"]'
    )!;
    await act(async () => setInputValue(catalogInput2, ""));
    await act(async () => {
      catalogInput2.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });

    // CustomModelsSection badge AND modelMeta must both clear.
    expect(customSection.querySelector('span[title="contextWindowOverrideHint"]')).toBeNull();
    expect(
      latestMeta?.customModels.find((m) => m.id === "shared-model")?.contextWindowOverride
    ).toBeUndefined();
  });

  it("refreshes ProviderModelsSection overrides when modelMeta prop updates", async () => {
    overridesStore.set("catalog-base", 300000);
    const baseProps = buildModelsSectionProps({
      models: [{ id: "catalog-base", name: "Catalog Base", source: "system" }],
      modelMeta: { customModels: [], modelCompatOverrides: [] },
    });
    const { el, root } = await renderNode(<ProviderModelsSection {...baseProps} />);
    expect(el.querySelector('[title="contextWindowOverrideHint"]')?.textContent).toContain(
      "300,000"
    );

    // Parent updates modelMeta with fresh modelContextOverrides (as useProviderModels does).
    await act(async () => {
      root.render(
        <ProviderModelsSection
          {...buildModelsSectionProps({
            models: [{ id: "catalog-base", name: "Catalog Base", source: "system" }],
            modelMeta: {
              customModels: [],
              modelCompatOverrides: [],
              modelContextOverrides: [{ modelId: "catalog-base", contextWindowOverride: 900000 }],
            },
          })}
        />
      );
    });
    expect(el.querySelector('[title="contextWindowOverrideHint"]')?.textContent).toContain(
      "900,000"
    );
  });

  it("refreshes an open untouched CustomModelsSection draft after inline catalog save and omits contextWindowOverride when saving an unrelated field", async () => {
    customModelsStore = [
      {
        id: "shared-model",
        name: "Shared Model",
        source: "manual",
        apiFormat: "chat-completions",
        supportedEndpoints: ["chat"],
      },
    ];

    const { el } = await renderNode(<ProviderPageSyncHarness />);
    const customSection = el.querySelector('[data-testid="custom-section"]') as HTMLElement;

    // Open CustomModelsSection edit form while model has no override ("").
    const customEditBtn = [...customSection.querySelectorAll("button")].find(
      (b) => b.getAttribute("title") === "edit"
    )!;
    await act(async () => customEditBtn.click());
    const customEditCtxInput = customSection.querySelector<HTMLInputElement>(
      'input[title="contextWindowOverrideHint"]:not(#custom-model-context-window)'
    )!;
    expect(customEditCtxInput.value).toBe("");

    // Set 512000 inline via the catalog row in ProviderModelsSection.
    const catalogRow = findCatalogRow(el, "shared-model")!;
    const catalogPencil = [...catalogRow.querySelectorAll("button")].find(
      (b) => b.getAttribute("title") === "contextWindowOverrideLabel"
    )!;
    act(() => catalogPencil.click());
    const catalogInput = catalogRow.querySelector<HTMLInputElement>(
      'input[aria-label="contextWindowOverrideLabel"]'
    )!;
    await act(async () => setInputValue(catalogInput, "512000"));
    await act(async () => {
      catalogInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });

    // Open untouched CustomModelsSection edit input must refresh to "512000".
    expect(customEditCtxInput.value).toBe("512000");

    // Toggle an unrelated field (supportsVision) and click Save without touching context input.
    putBodies = [];
    const visionCheckbox = customSection.querySelector<HTMLInputElement>(
      "#custom-model-edit-vision-shared-model"
    )!;
    await act(async () => visionCheckbox.click());
    const customSaveBtn = [...customSection.querySelectorAll("button")].find(
      (b) => b.textContent === "save"
    )!;
    await act(async () => customSaveBtn.click());

    expect(putBodies).toHaveLength(1);
    expect("contextWindowOverride" in putBodies[0]).toBe(false);
    expect(putBodies[0].supportsVision).toBe(true);
    expect(overridesStore.get("shared-model")).toBe(512000);
    expect(
      findCatalogRow(el, "shared-model")!.querySelector('[title="contextWindowOverrideHint"]')
        ?.textContent
    ).toContain("512,000");
  });

  it("preserves catalog-row update or clear when saving an untouched CustomModelsSection draft (including before refresh settles)", async () => {
    customModelsStore = [
      {
        id: "shared-model",
        name: "Shared Model",
        source: "manual",
        apiFormat: "chat-completions",
        supportedEndpoints: ["chat"],
      },
    ];
    overridesStore.set("shared-model", 256000);

    const { el } = await renderNode(<ProviderPageSyncHarness />);
    const customSection = el.querySelector('[data-testid="custom-section"]') as HTMLElement;

    // 1. Open edit form seeded with 256000, clear override via catalog row, save isFree.
    const customEditBtn = [...customSection.querySelectorAll("button")].find(
      (b) => b.getAttribute("title") === "edit"
    )!;
    await act(async () => customEditBtn.click());
    const customEditCtxInput = customSection.querySelector<HTMLInputElement>(
      'input[title="contextWindowOverrideHint"]:not(#custom-model-context-window)'
    )!;
    expect(customEditCtxInput.value).toBe("256000");

    const catalogRow = findCatalogRow(el, "shared-model")!;
    const catalogPencil = [...catalogRow.querySelectorAll("button")].find(
      (b) => b.getAttribute("title") === "contextWindowOverrideLabel"
    )!;
    act(() => catalogPencil.click());
    const catalogInput = catalogRow.querySelector<HTMLInputElement>(
      'input[aria-label="contextWindowOverrideLabel"]'
    )!;
    await act(async () => setInputValue(catalogInput, ""));
    await act(async () => {
      catalogInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });

    expect(customEditCtxInput.value).toBe("");
    putBodies = [];
    const freeCheckbox = customSection.querySelector<HTMLInputElement>(
      "#custom-model-edit-free-shared-model"
    )!;
    await act(async () => freeCheckbox.click());
    const customSaveBtn = [...customSection.querySelectorAll("button")].find(
      (b) => b.textContent === "save"
    )!;
    await act(async () => customSaveBtn.click());

    expect(putBodies).toHaveLength(1);
    expect("contextWindowOverride" in putBodies[0]).toBe(false);
    expect(putBodies[0].isFree).toBe(true);
    expect(overridesStore.has("shared-model")).toBe(false);

    // 2. Race scenario: open edit form while override is absent, update via catalog row while
    //    GET refresh is still pending, and immediately save supportsVision in CustomModelsSection.
    const customEditBtn2 = [...customSection.querySelectorAll("button")].find(
      (b) => b.getAttribute("title") === "edit"
    )!;
    await act(async () => customEditBtn2.click());

    let releaseGet!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseGet = resolve;
    });
    deferProviderModelsGet = () => gate;

    const catalogRow2 = findCatalogRow(el, "shared-model")!;
    const catalogPencil2 = [...catalogRow2.querySelectorAll("button")].find(
      (b) => b.getAttribute("title") === "contextWindowOverrideLabel"
    )!;
    act(() => catalogPencil2.click());
    const catalogInput2 = catalogRow2.querySelector<HTMLInputElement>(
      'input[aria-label="contextWindowOverrideLabel"]'
    )!;
    await act(async () => setInputValue(catalogInput2, "777000"));
    act(() => {
      catalogInput2.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    // Flush microtasks so the catalog PUT completes while its follow-up GET is still paused.
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(overridesStore.get("shared-model")).toBe(777000);

    putBodies = [];
    const visionCheckbox2 = customSection.querySelector<HTMLInputElement>(
      "#custom-model-edit-vision-shared-model"
    )!;
    await act(async () => visionCheckbox2.click());
    const customSaveBtn2 = [...customSection.querySelectorAll("button")].find(
      (b) => b.textContent === "save"
    )!;
    act(() => customSaveBtn2.click());
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // Save PUT fired before GET settled and omitted contextWindowOverride, preserving 777000.
    expect(putBodies).toHaveLength(1);
    expect("contextWindowOverride" in putBodies[0]).toBe(false);
    expect(overridesStore.get("shared-model")).toBe(777000);

    deferProviderModelsGet = null;
    await act(async () => {
      releaseGet();
      await gate;
    });
    expect(overridesStore.get("shared-model")).toBe(777000);
    expect(
      findCatalogRow(el, "shared-model")!.querySelector('[title="contextWindowOverrideHint"]')
        ?.textContent
    ).toContain("777,000");
  });

  it("does not clobber a dirty CustomModelsSection draft on catalog updates and still sends explicit edits/clears in PUT", async () => {
    customModelsStore = [
      {
        id: "shared-model",
        name: "Shared Model",
        source: "manual",
        apiFormat: "chat-completions",
        supportedEndpoints: ["chat"],
      },
    ];
    overridesStore.set("shared-model", 256000);

    const { el } = await renderNode(<ProviderPageSyncHarness />);
    const customSection = el.querySelector('[data-testid="custom-section"]') as HTMLElement;

    const customEditBtn = [...customSection.querySelectorAll("button")].find(
      (b) => b.getAttribute("title") === "edit"
    )!;
    await act(async () => customEditBtn.click());
    const customEditCtxInput = customSection.querySelector<HTMLInputElement>(
      'input[title="contextWindowOverrideHint"]:not(#custom-model-context-window)'
    )!;
    await act(async () => setInputValue(customEditCtxInput, "999000"));

    // External catalog-row save must not overwrite the operator's dirty input ("999000").
    const catalogRow = findCatalogRow(el, "shared-model")!;
    const catalogPencil = [...catalogRow.querySelectorAll("button")].find(
      (b) => b.getAttribute("title") === "contextWindowOverrideLabel"
    )!;
    act(() => catalogPencil.click());
    const catalogInput = catalogRow.querySelector<HTMLInputElement>(
      'input[aria-label="contextWindowOverrideLabel"]'
    )!;
    await act(async () => setInputValue(catalogInput, "333000"));
    await act(async () => {
      catalogInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(customEditCtxInput.value).toBe("999000");

    // Saving the dirty draft sends contextWindowOverride: 999000.
    putBodies = [];
    const customSaveBtn = [...customSection.querySelectorAll("button")].find(
      (b) => b.textContent === "save"
    )!;
    await act(async () => customSaveBtn.click());
    expect(putBodies).toHaveLength(1);
    expect(putBodies[0].contextWindowOverride).toBe(999000);
    expect(overridesStore.get("shared-model")).toBe(999000);

    // Explicitly clearing the context-window input in CustomModelsSection sends contextWindowOverride: null.
    const customEditBtn2 = [...customSection.querySelectorAll("button")].find(
      (b) => b.getAttribute("title") === "edit"
    )!;
    await act(async () => customEditBtn2.click());
    const customEditCtxInput2 = customSection.querySelector<HTMLInputElement>(
      'input[title="contextWindowOverrideHint"]:not(#custom-model-context-window)'
    )!;
    await act(async () => setInputValue(customEditCtxInput2, ""));
    putBodies = [];
    const customSaveBtn2 = [...customSection.querySelectorAll("button")].find(
      (b) => b.textContent === "save"
    )!;
    await act(async () => customSaveBtn2.click());
    expect(putBodies).toHaveLength(1);
    expect(putBodies[0].contextWindowOverride).toBeNull();
    expect(overridesStore.has("shared-model")).toBe(false);
  });

  it("preserves a newer override saved in CustomModelsSection when submitting an untouched inline catalog draft", async () => {
    customModelsStore = [
      {
        id: "shared-model",
        name: "Shared Model",
        source: "manual",
        apiFormat: "chat-completions",
        supportedEndpoints: ["chat"],
      },
    ];

    const { el } = await renderNode(<ProviderPageSyncHarness />);

    // 1. Open untouched empty inline catalog draft when model has no override.
    const catalogRow = findCatalogRow(el, "shared-model")!;
    const catalogPencil = [...catalogRow.querySelectorAll("button")].find(
      (b) => b.getAttribute("title") === "contextWindowOverrideLabel"
    )!;
    act(() => catalogPencil.click());
    const catalogInput = catalogRow.querySelector<HTMLInputElement>(
      'input[aria-label="contextWindowOverrideLabel"]'
    )!;
    expect(catalogInput.value).toBe("");

    // Concurrently save 512000 in CustomModelsSection.
    const customSection = el.querySelector('[data-testid="custom-section"]') as HTMLElement;
    const customEditBtn = [...customSection.querySelectorAll("button")].find(
      (b) => b.getAttribute("title") === "edit"
    )!;
    await act(async () => customEditBtn.click());
    const customEditCtxInput = customSection.querySelector<HTMLInputElement>(
      'input[title="contextWindowOverrideHint"]:not(#custom-model-context-window)'
    )!;
    await act(async () => setInputValue(customEditCtxInput, "512000"));
    const customSaveBtn = [...customSection.querySelectorAll("button")].find(
      (b) => b.textContent === "save"
    )!;
    await act(async () => customSaveBtn.click());
    expect(overridesStore.get("shared-model")).toBe(512000);

    // Catalog input resynced to 512000 while open and untouched.
    expect(catalogInput.value).toBe("512000");

    // Pressing Enter on untouched catalog draft must NOT send a PUT deleting 512000.
    putBodies = [];
    await act(async () => {
      catalogInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(putBodies.filter((b) => "contextWindowOverride" in b)).toHaveLength(0);
    expect(overridesStore.get("shared-model")).toBe(512000);
    expect(catalogRow.querySelector("input")).toBeNull();
    expect(catalogRow.querySelector('[title="contextWindowOverrideHint"]')?.textContent).toContain(
      "512,000"
    );
  });
});
