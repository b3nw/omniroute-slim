// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, it, expect, vi, afterEach } from "vitest";

vi.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}));

const { UsageLimitSettings } =
  await import("../../../src/app/(dashboard)/dashboard/api-manager/components/UsageLimitSettings");

const containers: Array<{ root: ReturnType<typeof createRoot>; el: HTMLDivElement }> = [];

function renderSettings(props: Partial<React.ComponentProps<typeof UsageLimitSettings>> = {}) {
  const el = document.createElement("div");
  document.body.appendChild(el);
  const root = createRoot(el);
  act(() => {
    root.render(
      <UsageLimitSettings
        enabled={true}
        dailyLimitUsd="10"
        weeklyLimitUsd="50"
        fiveHourLimitUsd="3"
        enabledLabel="Enabled"
        disabledLabel="Disabled"
        onEnabledChange={() => {}}
        onDailyLimitUsdChange={() => {}}
        onWeeklyLimitUsdChange={() => {}}
        onFiveHourLimitUsdChange={() => {}}
        {...props}
      />
    );
  });
  containers.push({ root, el });
  return el;
}

describe("UsageLimitSettings", () => {
  afterEach(() => {
    for (const { root, el } of containers) {
      act(() => root.unmount());
      el.remove();
    }
    containers.length = 0;
  });

  it("renders the 5-hour quota input with hint and propagates changes", () => {
    const onFiveHourLimitUsdChange = vi.fn();
    const el = renderSettings({ fiveHourLimitUsd: "3.5", onFiveHourLimitUsdChange });

    expect(el.textContent).toContain("fiveHourQuotaUsd");
    expect(el.textContent).toContain("fiveHourQuotaHint");

    const inputs = Array.from(el.querySelectorAll<HTMLInputElement>('input[type="number"]'));
    expect(inputs).toHaveLength(3);
    const fiveHourInput = inputs[2];
    expect(fiveHourInput.value).toBe("3.5");

    const setter = Object.getOwnPropertyDescriptor(
      window.HTMLInputElement.prototype,
      "value"
    )!.set!;
    act(() => {
      setter.call(fiveHourInput, "7.25");
      fiveHourInput.dispatchEvent(new Event("input", { bubbles: true }));
    });

    expect(onFiveHourLimitUsdChange).toHaveBeenCalledWith("7.25");
  });
});
