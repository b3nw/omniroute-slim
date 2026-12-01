"use client";

import { useTranslations } from "next-intl";
import { fmtFull } from "@/shared/utils/formatting";

/**
 * Provider-reported cache-read tokens. They are already part of input usage, so
 * this is shown beneath the input total and never added to it. `null` means the
 * selected history has no retained count; `+` marks a known partial subtotal.
 */
export default function CachedInputTokens({
  value,
  complete = true,
}: {
  value: number | null | undefined;
  complete?: boolean;
}) {
  const t = useTranslations("cache");
  const common = useTranslations("common");
  return (
    <span className="text-xs text-text-muted block" data-testid="cached-input-tokens">
      {t("cachedTokens")}: {value == null ? common("noData") : fmtFull(value)}
      {value != null && !complete && `+ (${t("cachedTokensPartial")})`}
    </span>
  );
}
