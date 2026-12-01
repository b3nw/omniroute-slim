"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import { useTranslations } from "next-intl";
import Button from "@/shared/components/Button";
import { useCopyToClipboard } from "@/shared/hooks/useCopyToClipboard";
import { parseRemoteOAuthCallbackInput } from "@/lib/oauth/remoteCallbackInput";

type Status = "validating" | "ready" | "saving" | "success" | "invalid";

/**
 * Drives the public Claude Code remote auth flow:
 * 1. Validates the ticket via `GET /api/connect/claude/{token}` and receives `authUrl`.
 * 2. Visitor opens Anthropic login in a new tab, authorizes, and copies `CODE#STATE`
 *    or the full callback URL.
 * 3. Posts `{ code, state }` to `POST /api/connect/claude/{token}` where the server
 *    verifies `state` and completes PKCE token exchange with the server-side verifier.
 */
export default function ClaudeConnectClient({ token }: { token: string }) {
  const t = useTranslations("auth");
  const tc = useTranslations("common");
  const [status, setStatus] = useState<Status>("validating");
  const [authUrl, setAuthUrl] = useState<string>("");
  const [callbackInput, setCallbackInput] = useState<string>("");
  const [error, setError] = useState<string | null>(null);
  const { copied, copy } = useCopyToClipboard();

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch(`/api/connect/claude/${encodeURIComponent(token)}`);
        if (cancelled) return;
        const data = await res.json().catch(() => ({}));
        if (res.ok && data?.valid && typeof data?.authUrl === "string" && data.authUrl) {
          setAuthUrl(data.authUrl);
          setStatus("ready");
        } else {
          setError(data?.error || t("remoteLinkInvalidOrExpired"));
          setStatus("invalid");
        }
      } catch {
        if (!cancelled) {
          setError(t("remoteLinkValidationError"));
          setStatus("invalid");
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [token, t]);

  const handleSubmit = useCallback(
    async (event: FormEvent) => {
      event.preventDefault();
      setError(null);

      const parsed = parseRemoteOAuthCallbackInput(callbackInput);
      if (!parsed || !parsed.code || !parsed.state) {
        setError(t("claudeInvalidCallbackInput"));
        return;
      }

      setStatus("saving");
      try {
        const res = await fetch(`/api/connect/claude/${encodeURIComponent(token)}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ code: parsed.code, state: parsed.state }),
        });
        const data = await res.json().catch(() => ({}));
        if (res.ok && data?.success) {
          setStatus("success");
          return;
        }
        setError(
          typeof data?.error === "string"
            ? data.error
            : data?.error?.message || t("claudeSaveConnectionError")
        );
        setStatus("ready");
      } catch {
        setError(t("claudeSaveConnectionError"));
        setStatus("ready");
      }
    },
    [callbackInput, token, t]
  );

  return (
    <div className="min-h-screen flex items-center justify-center bg-bg-base px-4 py-10">
      <div className="w-full max-w-md rounded-2xl border border-border bg-bg-subtle p-8 shadow-sm">
        <div className="mb-6 text-center">
          <div className="mb-3 inline-flex h-14 w-14 items-center justify-center rounded-full bg-primary/10 text-primary">
            <span className="material-symbols-outlined text-[28px]">key</span>
          </div>
          <h1 className="text-lg font-semibold text-text-main">{t("connectClaudeTitle")}</h1>
          <p className="mt-1 text-sm text-text-muted">{t("claudeConnectDescription")}</p>
        </div>

        {status === "validating" && (
          <p className="text-center text-sm text-text-muted">{t("validatingRemoteLink")}</p>
        )}

        {(status === "ready" || status === "saving") && (
          <div className="space-y-4">
            <p className="text-sm text-text-muted">{t("claudeRemoteInstructions")}</p>

            <div className="flex gap-2">
              <Button
                className="flex-1"
                icon="open_in_new"
                disabled={!authUrl || status === "saving"}
                onClick={() => window.open(authUrl, "_blank", "noopener,noreferrer")}
              >
                {t("openClaudeLogin")}
              </Button>
              <Button
                variant="secondary"
                icon="link"
                disabled={!authUrl || status === "saving"}
                onClick={() => copy(authUrl, "url")}
              >
                {copied === "url" ? tc("copied") : t("copyUrlShort")}
              </Button>
            </div>

            <form onSubmit={handleSubmit} className="space-y-3">
              <div>
                <label
                  htmlFor="claude-remote-callback-input"
                  className="mb-1 block text-xs font-medium text-text-muted"
                >
                  {t("claudePasteCodeLabel")}
                </label>
                <input
                  id="claude-remote-callback-input"
                  type="text"
                  value={callbackInput}
                  onChange={(e) => setCallbackInput(e.target.value)}
                  disabled={status === "saving"}
                  placeholder={t("claudePasteCodePlaceholder")}
                  autoComplete="off"
                  spellCheck={false}
                  className="w-full rounded-lg border border-border bg-bg-base px-3 py-2 text-sm text-text-main placeholder:text-text-muted/60 focus:border-primary focus:outline-none"
                />
              </div>

              {error && <p className="text-sm text-red-500">{error}</p>}

              <Button
                type="submit"
                className="w-full"
                icon="check"
                loading={status === "saving"}
                disabled={status === "saving" || !callbackInput.trim()}
              >
                {status === "saving" ? t("savingConnection") : t("claudeSubmitCode")}
              </Button>
            </form>
          </div>
        )}

        {status === "success" && (
          <div className="text-center">
            <div className="mb-3 inline-flex h-12 w-12 items-center justify-center rounded-full bg-green-500/10 text-green-500">
              <span className="material-symbols-outlined text-[26px]">check_circle</span>
            </div>
            <p className="font-medium text-text-main">{t("claudeConnected")}</p>
            <p className="mt-1 text-sm text-text-muted">{t("claudeConnectionRegistered")}</p>
          </div>
        )}

        {status === "invalid" && (
          <div className="text-center">
            <div className="mb-3 inline-flex h-12 w-12 items-center justify-center rounded-full bg-red-500/10 text-red-500">
              <span className="material-symbols-outlined text-[26px]">error</span>
            </div>
            <p className="text-sm text-text-muted">{error || t("remoteLinkInvalidOrExpired")}</p>
          </div>
        )}
      </div>
    </div>
  );
}
