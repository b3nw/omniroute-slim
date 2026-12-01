import CodexConnectClient from "../../codex/[token]/CodexConnectClient";
import ClaudeConnectClient from "./ClaudeConnectClient";
import UnsupportedConnectLink from "./UnsupportedConnectLink";

/**
 * Generalized public remote-auth connect page (outside the dashboard auth gate).
 *
 * Routes `/connect/{provider}/{token}` to the appropriate visitor client
 * component (`codex` -> browser device flow, `claude` -> hosted code-paste flow).
 */
export const dynamic = "force-dynamic";

export default async function RemoteConnectPage({
  params,
}: {
  params: Promise<{ provider: string; token: string }>;
}) {
  const { provider, token } = await params;

  if (provider === "codex") {
    return <CodexConnectClient token={token} />;
  }
  if (provider === "claude") {
    return <ClaudeConnectClient token={token} />;
  }

  return <UnsupportedConnectLink />;
}
