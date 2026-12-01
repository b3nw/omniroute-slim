"use client";

import { useTranslations } from "next-intl";

export default function UnsupportedConnectLink() {
  const t = useTranslations("auth");

  return (
    <div className="min-h-screen flex items-center justify-center bg-bg-base px-4 py-10">
      <div className="w-full max-w-md rounded-2xl border border-border bg-bg-subtle p-8 text-center shadow-sm">
        <div className="mb-3 inline-flex h-12 w-12 items-center justify-center rounded-full bg-red-500/10 text-red-500">
          <span className="material-symbols-outlined text-[26px]">error</span>
        </div>
        <h1 className="text-lg font-semibold text-text-main">{t("unsupportedRemoteLinkTitle")}</h1>
        <p className="mt-1 text-sm text-text-muted">{t("unsupportedRemoteLinkDescription")}</p>
      </div>
    </div>
  );
}
