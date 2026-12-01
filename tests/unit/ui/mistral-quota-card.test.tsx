// @vitest-environment jsdom
/**
 * Mistral Vibe / API Studio budget rendering on the Usage → Provider Limits card:
 * currency-aware `used / total` rows, PAYG overage, percentage-only fallback, status
 * messages for zero-allowance / RBAC payloads, the fixed Vibe-before-API order and
 * the disabled "Edit cutoffs" action for informational windows.
 */
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
  useLocale: () => "en",
}));

const { default: QuotaCardExpanded, resolveQuotaDisplayOrder } =
  await import("../../../src/app/(dashboard)/dashboard/usage/components/ProviderLimits/parts/QuotaCardExpanded");
const { default: QuotaProgressBar } =
  await import("../../../src/app/(dashboard)/dashboard/usage/components/ProviderLimits/QuotaProgressBar");
const { default: QuotaTable } =
  await import("../../../src/app/(dashboard)/dashboard/usage/components/ProviderLimits/QuotaTable");
const {
  parseQuotaData,
  computeCanEditCutoff,
  formatQuotaAmountPair,
  getQuotaRemainingPercentage,
  normalizePlanTier,
  topQuotas,
} = await import("../../../src/app/(dashboard)/dashboard/usage/components/ProviderLimits/utils");
const { PROVIDER_LABEL, PROVIDER_ORDER } =
  await import("../../../src/app/(dashboard)/dashboard/usage/components/ProviderLimits/constants");

const SOURCE = "mistralBillingBudget";
const RESET = new Date(Date.now() + 9 * 86_400_000).toISOString();
const cleanupCallbacks: Array<() => void> = [];

type Window = Record<string, unknown>;

function money(used: number, total: number, currency: string, pct: number, extra: Window = {}) {
  return {
    used,
    total,
    remaining: Math.max(0, Math.round((total - used) * 100) / 100),
    remainingPercentage: Math.min(100, Math.max(0, 100 - pct)),
    resetAt: RESET,
    unlimited: false,
    fractionReported: false,
    overPlan: pct > 100,
    currency,
    displayName: "Vibe Code (Monthly)",
    quotaSource: SOURCE,
    ...extra,
  };
}

const EDU = {
  plan: "Mistral Student (EDU)",
  quotas: {
    vibe_monthly: money(3.69, 150, "USD", 2.4615698),
    api_monthly: money(0, 15, "USD", 0.00002, { displayName: "API Studio (Monthly)" }),
  },
};

function render(node: React.ReactElement): HTMLDivElement {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  cleanupCallbacks.push(() => {
    act(() => root.unmount());
    container.remove();
  });
  act(() => {
    root.render(node);
  });
  return container;
}

function renderCard(data: Window, overrides: Window = {}) {
  const quotas = parseQuotaData("mistral", data);
  const container = render(
    <QuotaCardExpanded
      quotas={quotas}
      providerId="mistral"
      loading={false}
      error={null}
      message={typeof data.message === "string" ? data.message : null}
      hasStaleData={false}
      onRefresh={() => {}}
      onOpenCutoff={() => {}}
      onOpenCost={() => {}}
      canEditCutoff={computeCanEditCutoff(quotas)}
      hasCutoffOverrides={false}
      {...overrides}
    />
  );
  return { container, quotas, text: container.textContent ?? "" };
}

function editCutoffsButton(container: HTMLElement): HTMLButtonElement {
  const button = Array.from(container.querySelectorAll("button")).find((el) =>
    el.textContent?.includes("Edit cutoffs")
  );
  expect(button).toBeDefined();
  return button as HTMLButtonElement;
}

beforeEach(() => {
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(() => {
  while (cleanupCallbacks.length) cleanupCallbacks.pop()!();
});

describe("Mistral quota card", () => {
  it("renders the EDU USD budgets with cents and the clamped % left", () => {
    const { text, quotas } = renderCard(EDU);
    expect(quotas.map((q: Window) => q.name)).toEqual(["vibe_monthly", "api_monthly"]);
    expect(quotas[0]).toMatchObject({ currency: "USD", quotaSource: SOURCE });
    expect(text).toContain("Vibe Code (Monthly)");
    expect(text).toContain("API Studio (Monthly)");
    expect(text).toContain("$3.69 / $150.00");
    expect(text).toContain("$0.00 / $15.00");
    expect(text).toContain("98% left");
    expect(text).not.toContain("requests");
  });

  it("renders Pro EUR and unmapped ISO currencies with their prefix", () => {
    const pro = renderCard({
      plan: "Mistral Pro",
      quotas: { vibe_monthly: money(12.75, 255, "EUR", 5) },
    });
    expect(pro.text).toContain("€12.75 / €255.00");

    const chf = renderCard({
      plan: "Mistral Team",
      quotas: { vibe_monthly: money(10, 100, "CHF", 10) },
    });
    expect(chf.text).toContain("CHF 10.00 / CHF 100.00");
  });

  it("shows PAYG overage spend above the allowance at 0% left", () => {
    const { text } = renderCard({
      plan: "Mistral Student (EDU · PAYG)",
      quotas: {
        vibe_monthly: money(195, 150, "USD", 130, { displayName: "Vibe Code (Monthly) · PAYG" }),
      },
    });
    expect(text).toContain("Vibe Code (Monthly) · PAYG");
    expect(text).toContain("$195.00 / $150.00");
    expect(text).toContain("0% left");
  });

  it("renders a currency-less window as percentage-only (no $ and no count line)", () => {
    const { text, quotas } = renderCard({
      plan: "Mistral Pro",
      quotas: {
        vibe_monthly: {
          used: 40,
          total: 100,
          remaining: 60,
          remainingPercentage: 60,
          resetAt: RESET,
          unlimited: false,
          fractionReported: true,
          overPlan: false,
          displayName: "Vibe Code (Monthly)",
          quotaSource: SOURCE,
        },
      },
    });
    expect(quotas[0].fractionReported).toBe(true);
    expect(quotas[0].currency).toBeUndefined();
    expect(text).toContain("60% left");
    expect(text).not.toContain("$");
    expect(text).not.toContain("40 / 100");
  });

  const RBAC_MESSAGE =
    "Mistral API key lacks the see_org_inference_usage permission to view organization budgets.";
  const REJECTED_MESSAGE = "Mistral API key was rejected (HTTP 401). Check or rotate the key.";

  // Genuine zero allowance keeps `quotas: {}`; first-fetch /budget failures omit quotas
  // (undefined live) and persist as `quotas: null` in the Provider Limits cache.
  it.each([
    [
      "Free",
      {
        plan: "Mistral Free",
        quotas: {},
        message:
          "Mistral Free plan has no included monthly budget; API access is governed by free-tier rate limits.",
      },
    ],
    ["403 RBAC (live)", { plan: "Mistral Team", message: RBAC_MESSAGE }],
    ["403 RBAC (persisted)", { plan: "Mistral Team", quotas: null, message: RBAC_MESSAGE }],
    ["401 (live)", { message: REJECTED_MESSAGE }],
    ["401 (persisted)", { plan: null, quotas: null, message: REJECTED_MESSAGE }],
  ])("renders the %s status message instead of quota rows", (_label, data: Window) => {
    const { text, quotas, container } = renderCard(data);
    expect(quotas).toEqual([]);
    expect(text).toContain(data.message);
    expect(text).not.toContain("noQuotaData");
    expect(editCutoffsButton(container).disabled).toBe(true);
  });

  it("keeps vibe_monthly above api_monthly regardless of remaining %", () => {
    const data = {
      plan: "Mistral Pro",
      quotas: {
        api_monthly: money(1, 100, "USD", 1, { displayName: "API Studio (Monthly)" }),
        vibe_monthly: money(90, 100, "USD", 90),
      },
    };
    const { quotas, container } = renderCard(data);
    expect(quotas.map((q: Window) => q.name)).toEqual(["vibe_monthly", "api_monthly"]);
    expect(
      resolveQuotaDisplayOrder("mistral", quotas).map((q: Window) => q.name),
      "expanded card does not re-sort by remaining %"
    ).toEqual(["vibe_monthly", "api_monthly"]);
    expect(topQuotas(quotas, 3, "mistral").map((q: Window) => q.name)).toEqual([
      "vibe_monthly",
      "api_monthly",
    ]);
    const text = container.textContent ?? "";
    expect(text.indexOf("Vibe Code (Monthly)")).toBeLessThan(text.indexOf("API Studio (Monthly)"));
  });

  it("never enables Edit cutoffs for informational Mistral windows", () => {
    const { quotas, container } = renderCard(EDU);
    expect(computeCanEditCutoff(quotas)).toBe(false);
    expect(editCutoffsButton(container).disabled).toBe(true);
    // Control: a real routing window still enables cutoffs.
    expect(computeCanEditCutoff([{ name: "session", remainingPercentage: 50 }])).toBe(true);
  });

  it("legacy progress bar and table show currency pairs without a requests suffix", () => {
    const bar = render(
      <QuotaProgressBar
        label="vibe_monthly"
        used={3.69}
        total={150}
        percentage={98}
        currency="USD"
        quotaSource={SOURCE}
      />
    );
    expect(bar.textContent).toContain("$3.69 / $150.00");
    expect(bar.textContent).not.toContain("requests");

    const overage = render(
      <QuotaProgressBar label="x" used={195} total={150} percentage={-30} currency="USD" />
    );
    expect(overage.textContent).toContain("0% left");

    const table = render(<QuotaTable quotas={parseQuotaData("mistral", EDU)} />);
    expect(table.textContent).toContain("$3.69 / $150.00");
    expect(table.textContent).not.toContain("requests");
  });
});

describe("Mistral formatting helpers", () => {
  it("formatQuotaAmountPair keeps non-Mistral integer and count rows unchanged", () => {
    expect(formatQuotaAmountPair(0, 12, "USD")).toBe("$0 / $12");
    expect(formatQuotaAmountPair(0, 15, "USD", SOURCE)).toBe("$0.00 / $15.00");
    expect(formatQuotaAmountPair(1.5, 12, "gbp")).toBe("£1.50 / £12.00");
    expect(formatQuotaAmountPair(1234, 5000)).toBe("1,234 / 5,000");
    expect(formatQuotaAmountPair(5, 10, "jpy")).toBe("¥5 / ¥10");
  });

  it("getQuotaRemainingPercentage clamps to [0, 100] except over-plan surplus", () => {
    expect(getQuotaRemainingPercentage({ remainingPercentage: 130 })).toBe(100);
    expect(getQuotaRemainingPercentage({ remainingPercentage: -5 })).toBe(0);
    expect(getQuotaRemainingPercentage({ used: 195, total: 150 })).toBe(0);
    // A Mistral PAYG overage is over plan but reports 0% left.
    expect(getQuotaRemainingPercentage({ remainingPercentage: 0, overPlan: true })).toBe(0);
    // Firecrawl over-plan windows keep their inferred surplus above 100%.
    expect(getQuotaRemainingPercentage({ remainingPercentage: 145, overPlan: true })).toBe(145);
  });

  it("Mistral plan labels normalize to clean tiers", () => {
    expect(normalizePlanTier("Mistral Student (EDU)").label).toBe("Student");
    expect(normalizePlanTier("Mistral Pro").label).toBe("Pro");
    expect(normalizePlanTier("Mistral Team").label).toBe("Team");
    expect(normalizePlanTier("Mistral Free").label).toBe("Free");
    expect(normalizePlanTier("Mistral PAYG").label).toBe("PAYG");
    expect(normalizePlanTier("Mistral Enterprise").label).toBe("Enterprise");
  });

  it("Mistral has a Provider Limits label and order slot", () => {
    expect(PROVIDER_LABEL.mistral).toBe("Mistral");
    expect(PROVIDER_ORDER.mistral).toBe(20);
  });
});
