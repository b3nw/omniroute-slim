import assert from "node:assert/strict";
import { describe, it } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import {
  filterQuotasByVisibility,
  getHiddenQuotaRows,
  getQuotaVisibilityKey,
} from "../../src/app/(dashboard)/dashboard/usage/components/ProviderLimits/utils.tsx";
import GeminiModelQuotaCard from "../../src/app/(dashboard)/dashboard/usage/components/ProviderLimits/GeminiModelQuotaCard.tsx";
import { aggregateGeminiModelCards } from "../../src/shared/utils/geminiModelAggregation.ts";
import { GEMINI_AI_STUDIO_QUOTA_SOURCE } from "../../src/shared/utils/geminiAiStudioQuota.ts";

describe("provider quota visibility (upstream 9router#2371 port)", () => {
  const quotas = [
    { modelKey: "gemini-pro-agent", name: "Gemini 3.1 Pro (High)", used: 200, total: 1000 },
    {
      modelKey: "claude-opus-4-6-thinking",
      name: "Claude Opus 4.6 (Thinking)",
      used: 100,
      total: 1000,
    },
  ];

  it("derives a stable key preferring modelKey over name", () => {
    assert.equal(getQuotaVisibilityKey(quotas[0]), "gemini-pro-agent");
    assert.equal(getQuotaVisibilityKey({ name: "no-model-key" }), "no-model-key");
    assert.equal(getQuotaVisibilityKey(null), "");
    assert.equal(getQuotaVisibilityKey(undefined), "");
  });

  it("shows all quotas by default (no visibility config)", () => {
    assert.equal(filterQuotasByVisibility("antigravity", quotas, {}).length, 2);
    assert.deepEqual(getHiddenQuotaRows("antigravity", quotas, {}), []);
  });

  it("hides the configured provider row and reports it separately", () => {
    const visibility = { antigravity: { hidden: ["claude-opus-4-6-thinking"] } };

    const visible = filterQuotasByVisibility("antigravity", quotas, visibility);
    const hidden = getHiddenQuotaRows("antigravity", quotas, visibility);

    assert.deepEqual(
      visible.map((q) => q.modelKey),
      ["gemini-pro-agent"]
    );
    assert.deepEqual(
      hidden.map((q) => q.modelKey),
      ["claude-opus-4-6-thinking"]
    );
  });

  it("never applies one provider's hidden list to another provider", () => {
    const visibility = { codex: { hidden: ["gemini-pro-agent"] } };
    assert.equal(filterQuotasByVisibility("antigravity", quotas, visibility).length, 2);
    assert.deepEqual(getHiddenQuotaRows("antigravity", quotas, visibility), []);
  });

  it("returns an empty array for non-array quotas input", () => {
    assert.deepEqual(filterQuotasByVisibility("antigravity", undefined as unknown as [], {}), []);
    assert.deepEqual(getHiddenQuotaRows("antigravity", undefined as unknown as [], {}), []);
  });

  it("applies quotaVisibility hide/restore controls and status derivation on GeminiModelQuotaCard without mutating pool totals", () => {
    const makeWin = (name: "rpm" | "tpm" | "rpd", used: number, total: number) => ({
      name,
      displayName: name.toUpperCase(),
      model: "gemini-3.5-flash-lite",
      used,
      total,
      remaining: Math.max(0, total - used),
      remainingPercentage: ((total - used) / total) * 100,
      resetAt: "2026-11-26T00:00:00.000Z",
      unlimited: false,
      fractionReported: true,
      quotaSource: GEMINI_AI_STUDIO_QUOTA_SOURCE,
    });
    const connections = [
      { id: "g1", provider: "gemini", authType: "apikey", name: "Key 1", isActive: true },
    ];
    // TPM is 0% (critical), while RPM (80% left) and RPD (90% left) are healthy (ok).
    const quotaData = {
      g1: {
        plan: "Google AI Studio",
        model: "gemini-3.5-flash-lite",
        quotas: {
          rpm: makeWin("rpm", 3, 15),
          tpm: makeWin("tpm", 250_000, 250_000),
          rpd: makeWin("rpd", 50, 500),
        },
      },
    };
    const [card] = aggregateGeminiModelCards(connections, quotaData);
    assert.ok(card);

    // Without hiding TPM: cardStatus is critical (#ef4444) and TPM row is rendered
    const unfilteredHtml = renderToStaticMarkup(
      React.createElement(GeminiModelQuotaCard, {
        card,
        emailsVisible: true,
        loading: false,
        onRefreshModel: () => {},
        onRefreshAccount: () => {},
        onToggleActive: () => {},
        togglingActiveId: null,
        onHideQuota: () => {},
        onShowQuota: () => {},
      })
    );
    assert.ok(
      unfilteredHtml.includes("border-left:3px solid #ef4444"),
      "critical when TPM visible"
    );
    assert.ok(unfilteredHtml.includes("250,000 / 250,000"), "TPM bar rendered");
    assert.ok(unfilteredHtml.includes('data-testid="gemini-hide-quota-gemini-3.5-flash-lite-tpm"'));
    assert.equal(unfilteredHtml.includes("Hidden:"), false, "no hidden chip bar when none hidden");

    // With TPM hidden: TPM bar is hidden, restore chip appears, cardStatus recomputes to ok (#22c55e),
    // and underlying card pool totals remain untouched.
    const hiddenHtml = renderToStaticMarkup(
      React.createElement(GeminiModelQuotaCard, {
        card,
        emailsVisible: true,
        loading: false,
        onRefreshModel: () => {},
        onRefreshAccount: () => {},
        onToggleActive: () => {},
        togglingActiveId: null,
        quotaVisibility: { gemini: { hidden: ["tpm"] } },
        onHideQuota: () => {},
        onShowQuota: () => {},
      })
    );
    assert.ok(
      hiddenHtml.includes("border-left:3px solid #22c55e"),
      "status recomputed from visibleWindows (ok)"
    );
    assert.equal(hiddenHtml.includes("250,000 / 250,000"), false, "TPM bar hidden from body");
    assert.ok(hiddenHtml.includes("3 / 15"), "RPM bar stays visible");
    assert.ok(hiddenHtml.includes("50 / 500"), "RPD bar stays visible");
    assert.ok(hiddenHtml.includes("Hidden:"), "restore bar renders when onShowQuota provided");
    assert.ok(
      hiddenHtml.includes('data-testid="gemini-show-quota-gemini-3.5-flash-lite-tpm"'),
      "TPM restore chip rendered"
    );
    assert.equal(card.windows.length, 3, "underlying card windows untouched");
    assert.equal(card.windowsByKey.tpm.used, 250_000, "underlying card pool totals untouched");

    // When onHideQuota / onShowQuota are omitted, hide buttons and restore chip bar are omitted
    const readOnlyHtml = renderToStaticMarkup(
      React.createElement(GeminiModelQuotaCard, {
        card,
        emailsVisible: true,
        loading: false,
        onRefreshModel: () => {},
        onRefreshAccount: () => {},
        onToggleActive: () => {},
        togglingActiveId: null,
        quotaVisibility: { gemini: { hidden: ["tpm"] } },
      })
    );
    assert.equal(readOnlyHtml.includes("gemini-hide-quota-"), false);
    assert.equal(readOnlyHtml.includes("gemini-show-quota-"), false);
  });
});
