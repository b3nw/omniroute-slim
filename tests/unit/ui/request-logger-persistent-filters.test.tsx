// @vitest-environment jsdom
/**
 * /dashboard/logs persistent visibility filters (RequestLoggerV2 + RequestLoggerFilterLayer).
 *
 * - The first GET /api/usage/call-logs request always carries the hydrated
 *   localStorage prefs (no unfiltered request before hydration).
 * - "Hide internal" / "Hide embeddings" / "Categories" update the query, persist to
 *   localStorage, and survive unmount/remount.
 */
import React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn(), refresh: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => "/dashboard/logs",
}));

vi.mock("@/store/emailPrivacyStore", () => ({
  default: () => ({ emailsVisible: true }),
}));

const RequestLoggerV2 = (await import("../../../src/shared/components/RequestLoggerV2.tsx"))
  .default;
const { LOG_FILTER_PREFERENCES_STORAGE_KEY } =
  await import("../../../src/shared/components/requestLoggerPreferences.ts");

class FakeIntersectionObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
  takeRecords() {
    return [];
  }
}

let callLogUrls: URLSearchParams[] = [];
let container: HTMLElement;
let root: Root | null = null;

async function flush() {
  for (let i = 0; i < 5; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

async function mount() {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(<RequestLoggerV2 />);
  });
  await flush();
}

async function unmount() {
  if (root) {
    await act(async () => {
      root!.unmount();
    });
    root = null;
  }
  container?.remove();
}

function lastQuery(): URLSearchParams {
  expect(callLogUrls.length).toBeGreaterThan(0);
  return callLogUrls[callLogUrls.length - 1];
}

function savedPrefs() {
  return JSON.parse(localStorage.getItem(LOG_FILTER_PREFERENCES_STORAGE_KEY) ?? "null");
}

function button(title: string): HTMLButtonElement {
  const el = container.querySelector<HTMLButtonElement>(`button[title="${title}"]`);
  expect(el, `button[title=${title}]`).toBeTruthy();
  return el!;
}

function textButton(label: string): HTMLButtonElement {
  const el = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
    (candidate) => candidate.textContent?.trim() === label
  );
  expect(el, `button "${label}"`).toBeTruthy();
  return el!;
}

function categoryCheckbox(category: string): HTMLInputElement | null {
  return container.querySelector<HTMLInputElement>(`input[data-category="${category}"]`);
}

async function click(el: HTMLElement) {
  await act(async () => {
    el.click();
  });
  await flush();
}

async function openCategories() {
  await click(button("hideCategoriesTitle"));
  expect(container.querySelector('[role="dialog"]')).toBeTruthy();
}

beforeEach(() => {
  callLogUrls = [];
  if (!globalThis.localStorage) {
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => store.set(key, String(value)),
      removeItem: (key: string) => store.delete(key),
      clear: () => store.clear(),
    });
  }
  localStorage.clear();
  vi.stubGlobal("IntersectionObserver", FakeIntersectionObserver);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith("/api/usage/call-logs")) {
        callLogUrls.push(new URL(url, "http://localhost").searchParams);
        return Response.json([]);
      }
      if (url.startsWith("/api/provider-nodes")) return Response.json({ nodes: [] });
      if (url.startsWith("/api/logs/detail")) return Response.json({ enabled: false });
      return Response.json({});
    })
  );
});

afterEach(async () => {
  await unmount();
  vi.unstubAllGlobals();
});

describe("RequestLoggerV2 persistent visibility filters", () => {
  it("default mount sends hideInternal=1 without excludeCategories", async () => {
    await mount();
    expect(callLogUrls.length).toBeGreaterThan(0);
    for (const query of callLogUrls) {
      expect(query.get("hideInternal")).toBe("1");
      expect(query.has("excludeCategories")).toBe(false);
    }
    expect(button("hideInternalTooltip").getAttribute("aria-pressed")).toBe("true");
    expect(button("hideEmbeddingsTooltip").getAttribute("aria-pressed")).toBe("false");
    expect(button("hideInternalTooltip").getAttribute("type")).toBe("button");
  });

  it("never fires an unfiltered request before saved prefs hydrate", async () => {
    localStorage.setItem(
      LOG_FILTER_PREFERENCES_STORAGE_KEY,
      JSON.stringify({ hideInternal: false, excludedCategories: ["embeddings", "rerank"] })
    );
    await mount();
    expect(callLogUrls.length).toBeGreaterThan(0);
    for (const query of callLogUrls) {
      expect(query.has("hideInternal")).toBe(false);
      expect(query.get("excludeCategories")).toBe("embeddings,rerank");
    }
  });

  it("Hide internal toggles off, persists, and survives remount", async () => {
    await mount();
    await click(button("hideInternalTooltip"));
    expect(button("hideInternalTooltip").getAttribute("aria-pressed")).toBe("false");
    expect(savedPrefs()).toEqual({ hideInternal: false, excludedCategories: [] });
    expect(lastQuery().has("hideInternal")).toBe(false);

    await unmount();
    callLogUrls = [];
    await mount();
    expect(button("hideInternalTooltip").getAttribute("aria-pressed")).toBe("false");
    expect(callLogUrls[0].has("hideInternal")).toBe(false);
  });

  it("Hide embeddings toggles on, syncs with the Categories popover, and persists", async () => {
    await mount();
    await click(button("hideEmbeddingsTooltip"));
    expect(button("hideEmbeddingsTooltip").getAttribute("aria-pressed")).toBe("true");
    expect(savedPrefs()).toEqual({ hideInternal: true, excludedCategories: ["embeddings"] });
    expect(lastQuery().get("excludeCategories")).toBe("embeddings");
    expect(lastQuery().get("hideInternal")).toBe("1");

    await openCategories();
    expect(categoryCheckbox("embeddings")?.checked).toBe(true);
    await click(categoryCheckbox("embeddings")!);
    expect(button("hideEmbeddingsTooltip").getAttribute("aria-pressed")).toBe("false");
    expect(lastQuery().has("excludeCategories")).toBe(false);
    await click(categoryCheckbox("embeddings")!);
    expect(button("hideEmbeddingsTooltip").getAttribute("aria-pressed")).toBe("true");

    await unmount();
    callLogUrls = [];
    await mount();
    expect(button("hideEmbeddingsTooltip").getAttribute("aria-pressed")).toBe("true");
    expect(callLogUrls[0].get("excludeCategories")).toBe("embeddings");
  });

  it("Categories popover updates the query, shows a count badge, and closes on Escape / outside click", async () => {
    await mount();
    const trigger = button("hideCategoriesTitle");
    expect(trigger.getAttribute("aria-haspopup")).toBe("dialog");
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(container.querySelector('[data-testid="log-filter-categories-count"]')).toBeNull();

    await openCategories();
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(container.querySelectorAll('[role="dialog"] input[type="checkbox"]')).toHaveLength(11);
    await click(categoryCheckbox("images")!);
    await click(categoryCheckbox("rerank")!);
    expect(lastQuery().get("excludeCategories")).toBe("rerank,images");
    expect(savedPrefs().excludedCategories).toEqual(["rerank", "images"]);
    expect(
      container.querySelector('[data-testid="log-filter-categories-count"]')?.textContent
    ).toBe("2");

    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    });
    expect(container.querySelector('[role="dialog"]')).toBeNull();

    await openCategories();
    await act(async () => {
      document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    });
    expect(container.querySelector('[role="dialog"]')).toBeNull();
  });

  it("Show all and Reset defaults apply the documented preference sets", async () => {
    await mount();
    await click(button("hideEmbeddingsTooltip"));
    await openCategories();
    await click(categoryCheckbox("music")!);

    await click(textButton("hideCategoriesShowAll"));
    expect(savedPrefs()).toEqual({ hideInternal: false, excludedCategories: [] });
    expect(lastQuery().has("hideInternal")).toBe(false);
    expect(lastQuery().has("excludeCategories")).toBe(false);
    expect(button("hideInternalTooltip").getAttribute("aria-pressed")).toBe("false");

    await click(categoryCheckbox("chat")!);
    await click(textButton("hideCategoriesResetDefaults"));
    expect(savedPrefs()).toEqual({ hideInternal: true, excludedCategories: [] });
    expect(lastQuery().get("hideInternal")).toBe("1");
    expect(lastQuery().has("excludeCategories")).toBe(false);
  });
});
