import { MISTRAL_QUOTA_SOURCE } from "@/shared/utils/mistralQuota";

/** Symbol prefixes for common ISO 4217 codes; unmapped codes render as `"CHF "`. */
export const CURRENCY_SYMBOLS: Readonly<Record<string, string>> = {
  USD: "$",
  CNY: "¥",
  EUR: "€",
  GBP: "£",
  JPY: "¥",
  KRW: "₩",
  INR: "₹",
};

const CENTS_FORMAT: Intl.NumberFormatOptions = {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
};

/**
 * `used / total` text for a bounded quota row. Without a currency it keeps the
 * plain count format (`1,234 / 5,000`). With one, both sides get the currency
 * prefix, and cents are always shown for Mistral budgets or a fractional amount
 * (`$3.69 / $150.00`, `CHF 10.00 / CHF 100.00`) — integer-only currency rows from
 * other providers keep their existing `$0 / $12` shape.
 */
export function formatQuotaAmountPair(
  used: number,
  total: number,
  currency?: string,
  quotaSource?: string
): string {
  const code = typeof currency === "string" ? currency.trim().toUpperCase() : "";
  if (!code) return `${used.toLocaleString()} / ${total.toLocaleString()}`;
  const prefix = CURRENCY_SYMBOLS[code] ?? `${code} `;
  const options =
    quotaSource === MISTRAL_QUOTA_SOURCE || !Number.isInteger(used) || !Number.isInteger(total)
      ? CENTS_FORMAT
      : undefined;
  return `${prefix}${used.toLocaleString(undefined, options)} / ${prefix}${total.toLocaleString(undefined, options)}`;
}
