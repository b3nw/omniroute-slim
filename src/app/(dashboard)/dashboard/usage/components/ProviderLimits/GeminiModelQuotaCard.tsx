"use client";

import { useMemo, useState } from "react";
import Card from "@/shared/components/Card";
import Badge from "@/shared/components/Badge";
import ProviderIcon from "@/shared/components/ProviderIcon";
import { pickDisplayValue } from "@/shared/utils/maskEmail";
import {
  formatGeminiResetCountdown,
  GEMINI_WINDOW_ORDER,
  type GeminiAggregatedModelCard,
  type GeminiModelAccountBreakdown,
} from "@/shared/utils/geminiModelAggregation";
import QuotaMiniBar from "./QuotaMiniBar";
import {
  filterQuotasByVisibility,
  formatQuotaAmountPair,
  formatQuotaLabel,
  getBarColor,
  getHiddenQuotaRows,
  getQuotaVisibilityKey,
  worstStatus,
  type CardStatus,
} from "./utils";

const STATUS_BORDER: Record<CardStatus, string> = {
  critical: "#ef4444",
  alert: "#eab308",
  ok: "#22c55e",
  empty: "transparent",
};

const STATUS_DOT_CLASS: Record<CardStatus, string> = {
  critical: "bg-rose-500 shadow-[0_0_0_2px_rgba(244,63,94,0.16)]",
  alert: "bg-amber-400 shadow-[0_0_0_2px_rgba(251,191,36,0.2)]",
  ok: "bg-emerald-500 shadow-[0_0_0_2px_rgba(16,185,129,0.18)]",
  empty: "bg-slate-300 shadow-[0_0_0_2px_rgba(148,163,184,0.18)]",
};

export interface GeminiModelQuotaCardProps {
  card: GeminiAggregatedModelCard;
  emailsVisible: boolean;
  loading: boolean;
  defaultExpanded?: boolean;
  onRefreshModel: () => void;
  onRefreshAccount: (connectionId: string, provider: string) => void;
  onToggleActive: (connectionId: string, nextActive: boolean) => void;
  togglingActiveId: string | null;
  quotaVisibility?: Record<string, { hidden?: string[] }>;
  onHideQuota?: (quota: any) => void;
  onShowQuota?: (quota: any) => void;
  nowMs?: number;
}

function AccountDrilldownRow({
  account,
  emailsVisible,
  onRefreshAccount,
  onToggleActive,
  togglingActive,
  nowMs,
}: {
  account: GeminiModelAccountBreakdown;
  emailsVisible: boolean;
  onRefreshAccount: (connectionId: string, provider: string) => void;
  onToggleActive: (connectionId: string, nextActive: boolean) => void;
  togglingActive: boolean;
  nowMs?: number;
}) {
  const label =
    pickDisplayValue([account.name, account.displayName, account.email], emailsVisible, "gemini") ||
    account.connectionId;

  return (
    <div
      className={`rounded-md border border-border/60 bg-surface/70 px-2.5 py-2 flex flex-col gap-1.5 ${
        account.isActive ? "" : "opacity-60"
      }`}
      data-testid={`gemini-account-row-${account.connectionId}`}
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="truncate text-[11px] font-semibold text-text-main" title={label}>
            {label}
          </span>
          {!account.isActive && (
            <span className="rounded px-1 py-0.5 text-[9px] font-semibold uppercase tracking-wide bg-slate-500/15 text-text-muted">
              Inactive
            </span>
          )}
          {account.exhausted && (
            <span className="rounded px-1 py-0.5 text-[9px] font-semibold uppercase tracking-wide bg-rose-500/15 text-rose-500">
              Exhausted
            </span>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-0.5">
          <button
            type="button"
            disabled={togglingActive}
            onClick={(e) => {
              e.stopPropagation();
              if (!togglingActive) onToggleActive(account.connectionId, !account.isActive);
            }}
            title={
              account.isActive
                ? "Deactivate account (stop routing)"
                : "Activate account (resume routing)"
            }
            aria-label={account.isActive ? `Deactivate ${label}` : `Activate ${label}`}
            className={`p-0.5 rounded cursor-pointer hover:bg-black/[0.04] dark:hover:bg-white/[0.04] disabled:opacity-40 ${
              account.isActive ? "text-text-muted" : "text-rose-500"
            }`}
          >
            <span className="material-symbols-outlined text-[13px]">
              {account.isActive ? "toggle_on" : "toggle_off"}
            </span>
          </button>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onRefreshAccount(account.connectionId, "gemini");
            }}
            title={`Refresh ${label}`}
            aria-label={`Refresh ${label}`}
            className="p-0.5 rounded text-text-muted hover:text-text-main cursor-pointer hover:bg-black/[0.04] dark:hover:bg-white/[0.04]"
          >
            <span className="material-symbols-outlined text-[13px]">refresh</span>
          </button>
        </div>
      </div>

      {account.error ? (
        <div className="text-[10px] text-rose-500 truncate" title={account.error}>
          {account.error}
        </div>
      ) : (
        <div className="flex flex-col gap-1">
          {GEMINI_WINDOW_ORDER.map((key) => {
            const win = account.windows[key];
            const pct = Math.round(win.remainingPercentage);
            const colors = getBarColor(pct);
            const cd = formatGeminiResetCountdown(win.resetAt, nowMs);
            return (
              <div
                key={key}
                className="flex items-center justify-between gap-2 text-[10px] tabular-nums"
              >
                <span className="font-medium text-text-muted w-8 shrink-0">{win.displayName}</span>
                <span className="text-text-main truncate">
                  {formatQuotaAmountPair(win.used, win.total)}
                </span>
                <span className="font-semibold shrink-0" style={{ color: colors.text }}>
                  {win.remaining.toLocaleString()} left
                </span>
                <span className="text-text-muted shrink-0 min-w-[44px] text-right">
                  {cd ? `⏱ ${cd}` : "—"}
                </span>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

export default function GeminiModelQuotaCard({
  card,
  emailsVisible,
  loading,
  defaultExpanded = false,
  onRefreshModel,
  onRefreshAccount,
  onToggleActive,
  togglingActiveId,
  quotaVisibility,
  onHideQuota,
  onShowQuota,
  nowMs,
}: GeminiModelQuotaCardProps) {
  const [expanded, setExpanded] = useState(defaultExpanded);

  const visibleWindows = useMemo(
    () => filterQuotasByVisibility(card.provider, card.windows, quotaVisibility),
    [card.provider, card.windows, quotaVisibility]
  );
  const hiddenQuotaRows = useMemo(
    () => getHiddenQuotaRows(card.provider, card.windows, quotaVisibility),
    [card.provider, card.windows, quotaVisibility]
  );

  const cardStatus = useMemo<CardStatus>(
    () => (card.activeAccounts === 0 ? "empty" : worstStatus(visibleWindows)),
    [card.activeAccounts, visibleWindows]
  );
  // A green pool aggregate must not mask dead accounts: any exhausted account turns the
  // card edge red (Issue #53) while the status dot keeps reporting the pool aggregate.
  const edgeStatus: CardStatus = card.exhaustedAccounts > 0 ? "critical" : cardStatus;
  const exhaustedAccountLabels = card.accounts
    .filter((account) => account.exhausted)
    .map((account) =>
      pickDisplayValue([account.name, account.displayName, account.email], emailsVisible, "gemini")
    )
    .join(", ");

  const refreshedLabel = card.latestRefreshedAt
    ? new Date(card.latestRefreshedAt).toLocaleTimeString([], {
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hour12: false,
      })
    : null;

  return (
    <Card
      padding="none"
      className={`flex flex-col overflow-hidden transition-opacity ${
        card.activeAccounts > 0 ? "" : "opacity-60"
      }`}
      style={{ borderLeft: `3px solid ${STATUS_BORDER[edgeStatus]}` }}
      data-testid={`gemini-model-card-${card.model}`}
    >
      {/* Header */}
      <div className="flex min-h-[62px] items-center justify-between gap-2 px-3 py-2">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <span
            className="inline-flex size-7 shrink-0 items-center justify-center"
            title={cardStatus}
            aria-label={cardStatus}
          >
            <span className={`block size-3.5 rounded-full ${STATUS_DOT_CLASS[cardStatus]}`} />
          </span>
          <div className="flex size-7 shrink-0 items-center justify-center overflow-hidden rounded-md">
            <ProviderIcon providerId="gemini" size={24} type="color" />
          </div>
          <div className="flex min-w-0 flex-1 flex-col justify-center">
            <div className="flex h-4 min-w-0 items-center gap-1.5">
              <span
                className="truncate font-mono text-[12px] font-semibold leading-4 text-text-main"
                title={card.model}
              >
                {card.model}
              </span>
              <Badge variant="default" size="sm" dot className="h-4 px-1.5 py-0 leading-4 shrink-0">
                {card.plan}
              </Badge>
              {card.hasStaleData && (
                <span
                  className="material-symbols-outlined shrink-0 text-[12px] leading-4 text-amber-500"
                  title="Showing cached snapshot while refreshing"
                >
                  schedule
                </span>
              )}
            </div>
            <div className="flex items-center gap-1.5 text-[11px] text-text-muted tabular-nums">
              <span className="truncate">{card.headerSummary}</span>
              {card.exhaustedAccounts > 0 && (
                <span
                  className="shrink-0 rounded bg-rose-500/12 px-1 py-0 text-[10px] font-medium text-rose-500"
                  title={exhaustedAccountLabels || undefined}
                  data-testid={`gemini-exhausted-accounts-${card.model}`}
                >
                  {card.exhaustedAccounts} exhausted
                </span>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* Body: aggregated count-based RPM / TPM / RPD windows */}
      <div className="border-t border-border bg-bg-subtle/30 px-3 py-2.5 flex flex-col gap-1.5">
        <div className="flex flex-col divide-y divide-border/40">
          {visibleWindows.map((win) => {
            const pct = Math.round(win.remainingPercentage);
            const colors = getBarColor(pct);
            const cd = formatGeminiResetCountdown(win.resetAt, nowMs);

            return (
              <div
                key={win.name}
                className="flex flex-col gap-1 py-1"
                title={`${win.displayName} (${card.model})`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[12px] font-medium text-text-main truncate">
                    {win.displayName}
                  </span>
                  <div className="flex items-center gap-1 shrink-0">
                    <span
                      className="text-[12px] font-bold tabular-nums shrink-0"
                      style={{ color: colors.text }}
                    >
                      {pct}% left
                    </span>
                    {typeof onHideQuota === "function" && (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onHideQuota(win);
                        }}
                        className="inline-flex size-5 shrink-0 items-center justify-center rounded text-text-muted transition-colors hover:bg-black/5 hover:text-text-main dark:hover:bg-white/5 cursor-pointer"
                        title="Hide this quota row"
                        aria-label={`Hide ${win.displayName}`}
                        data-testid={`gemini-hide-quota-${card.model}-${win.name}`}
                      >
                        <span className="material-symbols-outlined text-[13px] leading-none">
                          visibility_off
                        </span>
                      </button>
                    )}
                  </div>
                </div>
                <QuotaMiniBar percent={pct} size="sm" />
                <div className="flex items-center justify-between gap-2 text-[10px] text-text-muted tabular-nums">
                  <span>{formatQuotaAmountPair(win.used, win.total)}</span>
                  {win.exhaustedAccountCount > 0 ? (
                    <span
                      className="font-medium text-rose-500"
                      data-testid={`gemini-window-exhausted-${card.model}-${win.name}`}
                    >
                      {win.exhaustedAccountCount}/{win.activeAccountCount} exhausted
                    </span>
                  ) : null}
                  {cd ? <span>⏱ Resets in {cd}</span> : null}
                </div>
              </div>
            );
          })}
        </div>

        {hiddenQuotaRows.length > 0 && typeof onShowQuota === "function" && (
          <div
            className="flex flex-wrap items-center gap-1 border-t border-border/40 pt-1.5 text-[10px] text-text-muted"
            data-testid={`gemini-hidden-quotas-${card.model}`}
          >
            <span className="material-symbols-outlined text-[12px]">visibility_off</span>
            <span>Hidden:</span>
            {hiddenQuotaRows.map((q) => {
              const key = getQuotaVisibilityKey(q);
              return (
                <button
                  key={key}
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onShowQuota(q);
                  }}
                  className="rounded-md border border-border px-1.5 py-0.5 transition-colors hover:bg-black/5 hover:text-text-main dark:hover:bg-white/5 cursor-pointer"
                  title="Show this quota row"
                  data-testid={`gemini-show-quota-${card.model}-${key}`}
                >
                  {q.displayName || formatQuotaLabel(q.name)}
                </button>
              );
            })}
          </div>
        )}

        {/* Expandable per-account drill-down */}
        <button
          type="button"
          aria-expanded={expanded}
          onClick={(e) => {
            e.stopPropagation();
            setExpanded((prev) => !prev);
          }}
          className="mt-0.5 inline-flex items-center justify-between gap-1 text-[11px] font-medium px-2 py-1 rounded-md border border-border bg-bg-subtle hover:bg-black/[0.04] dark:hover:bg-white/[0.04] cursor-pointer text-text-main"
          data-testid={`gemini-drilldown-toggle-${card.model}`}
        >
          <span>Per-account breakdown ({card.accounts.length})</span>
          <span className="material-symbols-outlined text-[14px]">
            {expanded ? "expand_less" : "expand_more"}
          </span>
        </button>

        {expanded && (
          <div
            className="flex flex-col gap-1.5 pt-1"
            data-testid={`gemini-drilldown-panel-${card.model}`}
          >
            {card.accounts.map((account) => (
              <AccountDrilldownRow
                key={account.connectionId}
                account={account}
                emailsVisible={emailsVisible}
                onRefreshAccount={onRefreshAccount}
                onToggleActive={onToggleActive}
                togglingActive={togglingActiveId === account.connectionId}
                nowMs={nowMs}
              />
            ))}
          </div>
        )}

        {/* Footer */}
        <div className="flex flex-wrap items-center justify-between gap-1.5 pt-1.5 border-t border-border/40">
          {refreshedLabel && (
            <span
              className={`text-[10px] tabular-nums shrink-0 ${
                card.hasStaleData ? "text-amber-500" : "text-text-muted"
              }`}
              title={`Last refreshed: ${refreshedLabel}`}
            >
              Updated {refreshedLabel}
            </span>
          )}
          <div className="flex items-center justify-end gap-1.5 ml-auto">
            <button
              type="button"
              disabled={loading}
              onClick={(e) => {
                e.stopPropagation();
                onRefreshModel();
              }}
              className="inline-flex shrink-0 items-center gap-1 text-[11px] font-medium px-2 py-1 rounded-md border border-border bg-bg-subtle hover:bg-black/[0.04] dark:hover:bg-white/[0.04] disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
            >
              <span
                className={`material-symbols-outlined text-[12px] ${loading ? "animate-spin" : ""}`}
              >
                refresh
              </span>
              Refresh now
            </button>
          </div>
        </div>
      </div>
    </Card>
  );
}
