"use client";

import { useTranslations } from "next-intl";
import Button from "./Button";
import ChatGptLogo from "./ChatGptLogo";

type Props = {
  href?: string;
  onClick?: () => void;
  disabled?: boolean;
  busy?: boolean;
  opensDialog?: boolean;
  intent?: "signin" | "continue";
};

// Same visual as the primary large Button, for the authorization link.
const LINK_CLASS =
  "inline-flex max-w-full items-center justify-center gap-2 font-medium transition-all duration-200 bg-[image:var(--grad-brand)] text-white shadow-sm hover:brightness-105 h-11 px-6 text-sm rounded-control";

// Official SIWC wording and logo: https://developers.openai.com/siwc/website
// The inline logo follows the button ink, so the same markup works under every theme.
export default function ChatGptSignInButton({
  href,
  onClick,
  disabled,
  busy,
  opensDialog,
  intent = "signin",
}: Props) {
  const t = useTranslations("chatgptSignIn");
  const content = (
    <>
      <ChatGptLogo className="shrink-0" />
      <span>{t(intent === "continue" ? "continue" : "signIn")}</span>
    </>
  );
  if (href) {
    return (
      <a className={LINK_CLASS} href={href} target="_blank" rel="noreferrer">
        {content}
      </a>
    );
  }
  return (
    <Button
      size="lg"
      className="max-w-full"
      onClick={onClick}
      disabled={disabled}
      loading={busy}
      aria-haspopup={opensDialog ? "dialog" : undefined}
    >
      {content}
    </Button>
  );
}
