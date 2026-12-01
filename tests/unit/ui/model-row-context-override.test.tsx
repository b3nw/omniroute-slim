// @vitest-environment jsdom
/**
 * Catalog (native-provider) ModelRow gets an opt-in context-window override editor:
 *  1) no callback -> no affordance (row unchanged).
 *  2) an existing override shows as the context-window badge with the number.
 *  3) edit + Enter saves the number.
 *  4) blank saves null (clear).
 *  5) invalid saves NaN and keeps the editor open.
 *  6) Escape cancels without saving.
 */
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, it, expect, vi, afterEach } from "vitest";
import type { ModelRowProps } from "../../../src/app/(dashboard)/dashboard/providers/[id]/components/ModelRow";

vi.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}));

type StubProps = { children?: React.ReactNode; onClick?: () => void };

vi.mock("@/shared/components", () => ({
  Badge: ({ children }: StubProps) => <span>{children}</span>,
  Button: ({ children, onClick }: StubProps) => <button onClick={onClick}>{children}</button>,
}));

vi.mock(
  "../../../src/app/(dashboard)/dashboard/providers/[id]/components/ModelCompatPopover",
  () => ({ default: () => null })
);

const { default: ModelRow } =
  await import("../../../src/app/(dashboard)/dashboard/providers/[id]/components/ModelRow");

const t = (key: string) => key;
const noop = () => {};

const setInputValue = (input: HTMLInputElement, value: string) => {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!;
  setter.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
};

const containers: Array<{ root: ReturnType<typeof createRoot>; el: HTMLDivElement }> = [];

function mount(props: Partial<ModelRowProps> = {}) {
  const el = document.createElement("div");
  document.body.appendChild(el);
  const root = createRoot(el);
  act(() => {
    root.render(
      <ModelRow
        model={{ id: "gpt-5", name: "GPT 5", source: "system" }}
        fullModel="openai/gpt-5"
        provider="openai"
        onCopy={noop}
        t={t}
        effectiveModelNormalize={() => false}
        effectiveModelPreserveDeveloper={() => false}
        saveModelCompatFlags={noop}
        getUpstreamHeadersRecord={() => ({})}
        {...props}
      />
    );
  });
  containers.push({ root, el });
  return el;
}

const overrideBadge = (el: HTMLElement) =>
  el.querySelector<HTMLElement>('span[title="contextWindowOverrideHint"]');

const overrideButton = (el: HTMLElement) =>
  [...el.querySelectorAll("button")].find(
    (b) => b.getAttribute("title") === "contextWindowOverrideLabel"
  );

const pressKey = async (input: HTMLInputElement, key: string) => {
  await act(async () => {
    input.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
  });
};

afterEach(() => {
  for (const { root, el } of containers.splice(0)) {
    act(() => root.unmount());
    el.remove();
  }
});

describe("catalog ModelRow context-window override", () => {
  it("shows no affordance and no badge without a callback", () => {
    const el = mount({ contextWindowOverride: 5000 });
    expect(overrideButton(el)).toBeUndefined();
    expect(el.querySelector("input")).toBeNull();
    // Without a callback the row is exactly as before: not even a badge.
    expect(overrideBadge(el)).toBeNull();
  });

  it("shows an existing override as a badge with the number", () => {
    const el = mount({
      contextWindowOverride: 200000,
      onSaveContextWindowOverride: async () => {},
    });
    expect(overrideBadge(el)?.textContent).toBe("200,000");
  });

  it("opens seeded with the current value and saves a number on Enter", async () => {
    const saved: Array<[string, number | null]> = [];
    const el = mount({
      contextWindowOverride: 128000,
      onSaveContextWindowOverride: async (id: string, value: number | null) => {
        saved.push([id, value]);
      },
    });
    act(() => overrideButton(el)!.click());
    const input = el.querySelector("input") as HTMLInputElement;
    expect(input.value).toBe("128000");
    await act(async () => setInputValue(input, "1000000"));
    await pressKey(input, "Enter");
    expect(saved).toEqual([["gpt-5", 1000000]]);
    // Saved successfully -> editor closes.
    expect(el.querySelector("input")).toBeNull();
  });

  it("saves null when the field is blank (clears the override)", async () => {
    const saved: Array<number | null> = [];
    const el = mount({
      contextWindowOverride: 8000,
      onSaveContextWindowOverride: async (_id: string, value: number | null) => {
        saved.push(value);
      },
    });
    act(() => overrideButton(el)!.click());
    const input = el.querySelector("input") as HTMLInputElement;
    await act(async () => setInputValue(input, ""));
    await pressKey(input, "Enter");
    expect(saved).toEqual([null]);
  });

  it("signals invalid input with NaN and keeps the editor open", async () => {
    const saved: Array<number | null> = [];
    const el = mount({
      onSaveContextWindowOverride: async (_id: string, value: number | null) => {
        saved.push(value);
      },
    });
    act(() => overrideButton(el)!.click());
    const input = el.querySelector("input") as HTMLInputElement;
    await act(async () => setInputValue(input, "0"));
    await pressKey(input, "Enter");
    expect(saved).toHaveLength(1);
    expect(Number.isNaN(saved[0] as number)).toBe(true);
    expect(el.querySelector("input")).not.toBeNull();
  });

  it("Escape cancels without saving", async () => {
    const saved: Array<number | null> = [];
    const el = mount({
      contextWindowOverride: 8000,
      onSaveContextWindowOverride: async (_id: string, value: number | null) => {
        saved.push(value);
      },
    });
    act(() => overrideButton(el)!.click());
    const input = el.querySelector("input") as HTMLInputElement;
    await act(async () => setInputValue(input, "99"));
    await pressKey(input, "Escape");
    expect(saved).toEqual([]);
    expect(el.querySelector("input")).toBeNull();
    expect(el.textContent).toContain("8,000");
  });

  it("rejects numeric overflow and non-safe integers with NaN while keeping draft open", async () => {
    const saved: Array<number | null> = [];
    const el = mount({
      contextWindowOverride: 128000,
      onSaveContextWindowOverride: async (_id: string, value: number | null) => {
        saved.push(value);
        return false;
      },
    });
    act(() => overrideButton(el)!.click());
    const input = el.querySelector("input") as HTMLInputElement;
    const overflow = "9".repeat(309);
    await act(async () => setInputValue(input, overflow));
    await pressKey(input, "Enter");
    expect(saved).toHaveLength(1);
    expect(Number.isNaN(saved[0] as number)).toBe(true);
    const stillOpen = el.querySelector("input") as HTMLInputElement | null;
    expect(stillOpen).not.toBeNull();
    expect(stillOpen!.value).toBe(overflow);
  });

  it("keeps the editor open with the typed draft when onSave returns false", async () => {
    const el = mount({
      contextWindowOverride: 128000,
      onSaveContextWindowOverride: async () => false,
    });
    act(() => overrideButton(el)!.click());
    const input = el.querySelector("input") as HTMLInputElement;
    await act(async () => setInputValue(input, "256000"));
    await pressKey(input, "Enter");
    const stillOpen = el.querySelector("input") as HTMLInputElement | null;
    expect(stillOpen).not.toBeNull();
    expect(stillOpen!.value).toBe("256000");
  });

  it("keeps the editor open with the typed draft when onSave rejects", async () => {
    const el = mount({
      contextWindowOverride: 128000,
      onSaveContextWindowOverride: async () => {
        throw new Error("save failed");
      },
    });
    act(() => overrideButton(el)!.click());
    const input = el.querySelector("input") as HTMLInputElement;
    await act(async () => setInputValue(input, "512000"));
    await pressKey(input, "Enter");
    const stillOpen = el.querySelector("input") as HTMLInputElement | null;
    expect(stillOpen).not.toBeNull();
    expect(stillOpen!.value).toBe("512000");
  });

  it("does not emit a destructive null save when submitting blank with no existing override", async () => {
    const saved: Array<number | null> = [];
    const el = mount({
      contextWindowOverride: null,
      onSaveContextWindowOverride: async (_id: string, value: number | null) => {
        saved.push(value);
      },
    });
    act(() => overrideButton(el)!.click());
    const input = el.querySelector("input") as HTMLInputElement;
    expect(input.value).toBe("");
    await pressKey(input, "Enter");
    expect(saved).toEqual([]);
    expect(el.querySelector("input")).toBeNull();
  });

  it("disables edit button and blocks opening/saving when contextOverrideDisabled is true", async () => {
    const saved: Array<number | null> = [];
    const el = mount({
      contextWindowOverride: undefined,
      contextOverrideDisabled: true,
      onSaveContextWindowOverride: async (_id: string, value: number | null) => {
        saved.push(value);
      },
    });
    const editBtn = overrideButton(el)!;
    expect(editBtn).toBeDefined();
    expect(editBtn.disabled).toBe(true);
    act(() => editBtn.click());
    expect(el.querySelector("input")).toBeNull();
    expect(saved).toEqual([]);
  });

  it("blocks Save button and Enter when contextOverrideDisabled flips to true while editor is open", async () => {
    const saved: Array<number | null> = [];
    const onSave = async (_id: string, value: number | null) => {
      saved.push(value);
    };
    const el = document.createElement("div");
    document.body.appendChild(el);
    const root = createRoot(el);
    containers.push({ root, el });

    const renderRow = (disabled: boolean) =>
      act(() => {
        root.render(
          <ModelRow
            model={{ id: "gpt-5", name: "GPT 5", source: "system" }}
            fullModel="openai/gpt-5"
            provider="openai"
            onCopy={noop}
            t={t}
            effectiveModelNormalize={() => false}
            effectiveModelPreserveDeveloper={() => false}
            saveModelCompatFlags={noop}
            getUpstreamHeadersRecord={() => ({})}
            contextWindowOverride={disabled ? undefined : 128000}
            contextOverrideDisabled={disabled}
            onSaveContextWindowOverride={onSave}
          />
        );
      });

    renderRow(false);
    act(() => overrideButton(el)!.click());
    expect(el.querySelector("input")).not.toBeNull();

    // Simulate switching into unloaded/disabled state while editor is open.
    renderRow(true);
    const input = el.querySelector("input") as HTMLInputElement;
    const saveBtn = [...el.querySelectorAll("button")].find(
      (b) => b.getAttribute("aria-label")?.toLowerCase() === "save"
    )!;
    expect(input.disabled).toBe(true);
    expect(saveBtn.disabled).toBe(true);

    await act(async () => saveBtn.click());
    await pressKey(input, "Enter");
    expect(saved).toEqual([]);
  });

  it("does not delete a concurrently-set override when submitting an untouched empty draft", async () => {
    const saved: Array<number | null> = [];
    const onSave = async (_id: string, value: number | null) => {
      saved.push(value);
    };
    const el = document.createElement("div");
    document.body.appendChild(el);
    const root = createRoot(el);
    containers.push({ root, el });

    const renderRow = (override: number | null) =>
      act(() => {
        root.render(
          <ModelRow
            model={{ id: "gpt-5", name: "GPT 5", source: "system" }}
            fullModel="openai/gpt-5"
            provider="openai"
            onCopy={noop}
            t={t}
            effectiveModelNormalize={() => false}
            effectiveModelPreserveDeveloper={() => false}
            saveModelCompatFlags={noop}
            getUpstreamHeadersRecord={() => ({})}
            contextWindowOverride={override}
            onSaveContextWindowOverride={onSave}
          />
        );
      });

    renderRow(null);
    act(() => overrideButton(el)!.click());
    const input = el.querySelector("input") as HTMLInputElement;
    expect(input).not.toBeNull();
    expect(input.value).toBe("");

    // Concurrently set override to 512000 (e.g. from CustomModelsSection)
    renderRow(512000);

    // Operator presses Enter on the untouched inline draft
    await pressKey(input, "Enter");

    // Must NOT emit onSave(null), preserving the newly set override
    expect(saved).toEqual([]);
    expect(el.querySelector("input")).toBeNull();
    expect(overrideBadge(el)?.textContent).toBe("512,000");
  });

  it("does not overwrite a concurrently-changed override when submitting an untouched pre-filled draft", async () => {
    const saved: Array<number | null> = [];
    const onSave = async (_id: string, value: number | null) => {
      saved.push(value);
    };
    const el = document.createElement("div");
    document.body.appendChild(el);
    const root = createRoot(el);
    containers.push({ root, el });

    const renderRow = (override: number | null) =>
      act(() => {
        root.render(
          <ModelRow
            model={{ id: "gpt-5", name: "GPT 5", source: "system" }}
            fullModel="openai/gpt-5"
            provider="openai"
            onCopy={noop}
            t={t}
            effectiveModelNormalize={() => false}
            effectiveModelPreserveDeveloper={() => false}
            saveModelCompatFlags={noop}
            getUpstreamHeadersRecord={() => ({})}
            contextWindowOverride={override}
            onSaveContextWindowOverride={onSave}
          />
        );
      });

    renderRow(256000);
    act(() => overrideButton(el)!.click());
    const input = el.querySelector("input") as HTMLInputElement;
    expect(input).not.toBeNull();
    expect(input.value).toBe("256000");

    // Concurrently change override to 777000 (e.g. from CustomModelsSection)
    renderRow(777000);

    // Operator presses Enter on the untouched inline draft
    await pressKey(input, "Enter");

    // Must NOT call onSave with the stale 256000 draft, preserving 777000
    expect(saved).toEqual([]);
    expect(el.querySelector("input")).toBeNull();
    expect(overrideBadge(el)?.textContent).toBe("777,000");
  });
});
