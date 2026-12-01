"use client";

import { Modal, Button } from "@/shared/components";
import { useTranslations } from "next-intl";
import { providerText, type ProviderMessageTranslator } from "../providerPageHelpers";

type ExternalLinkModalProps = {
  isOpen: boolean;
  onClose: () => void;
  loading: boolean;
  error: string | null;
  url: string;
  copied: string | false;
  onCopy: (text: string, key: string) => void;
  providerName?: string;
};

export default function ExternalLinkModal({
  isOpen,
  onClose,
  loading,
  error,
  url,
  copied,
  onCopy,
  providerName,
}: ExternalLinkModalProps) {
  const t = useTranslations("providers") as unknown as ProviderMessageTranslator;
  const tc = useTranslations("common");
  const resolvedProviderName = providerName?.trim() || "OAuth";

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title={providerText(t, "remoteAuthLinkModalTitle", "Generate {providerName} Auth Link", {
        providerName: resolvedProviderName,
      })}
    >
      <div className="space-y-4">
        <p className="text-sm text-text-muted">
          {providerText(
            t,
            "remoteAuthLinkModalDescription",
            "Share this single-use link with the person who will authenticate the {providerName} account. They open it in their own browser, complete the login, and the connection is registered here. The link expires in 24 hours.",
            { providerName: resolvedProviderName }
          )}
        </p>
        {loading ? (
          <p className="text-sm text-text-muted">
            {providerText(t, "remoteAuthLinkGenerating", "Generating link...")}
          </p>
        ) : error ? (
          <p className="text-sm text-red-500">{error}</p>
        ) : url ? (
          <>
            <div className="rounded-lg border border-border bg-bg-base p-3 break-all text-sm text-text-main">
              {url}
            </div>
            <div className="flex gap-2">
              <Button
                className="flex-1"
                icon="open_in_new"
                onClick={() => window.open(url, "_blank", "noopener,noreferrer")}
              >
                {tc("open")}
              </Button>
              <Button
                variant="secondary"
                icon="content_copy"
                onClick={() => onCopy(url, "extlink")}
              >
                {copied === "extlink" ? tc("copied") : tc("copy")}
              </Button>
            </div>
            <p className="flex items-center gap-2 text-xs text-text-muted">
              <span className="material-symbols-outlined animate-spin text-[16px]">sync</span>
              {providerText(
                t,
                "remoteAuthLinkWaiting",
                "Waiting for browser authentication. This window refreshes automatically."
              )}
            </p>
          </>
        ) : null}
      </div>
    </Modal>
  );
}
