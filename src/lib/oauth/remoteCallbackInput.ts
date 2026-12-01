/**
 * Pure parser for remote OAuth code-paste callback inputs.
 *
 * Accepts either:
 * - Anthropic's hosted callback copy-paste string: `CODE#STATE`
 * - A full callback URL: `https://platform.claude.com/oauth/code/callback?code=CODE&state=STATE`
 * - A bare authorization code (state omitted)
 *
 * Client-safe (zero Node-only imports).
 */
export interface ParsedRemoteOAuthCallback {
  code: string;
  state?: string;
}

function splitCodeAndFragment(rawCode: string): { code: string; fragmentState?: string } {
  const hashIdx = rawCode.indexOf("#");
  if (hashIdx === -1) {
    return { code: rawCode.trim() };
  }
  const code = rawCode.slice(0, hashIdx).trim();
  const fragmentState = rawCode.slice(hashIdx + 1).trim();
  return {
    code,
    ...(fragmentState ? { fragmentState } : {}),
  };
}

export function parseRemoteOAuthCallbackInput(rawInput: string): ParsedRemoteOAuthCallback | null {
  if (typeof rawInput !== "string") return null;
  const trimmed = rawInput.trim();
  if (!trimmed) return null;

  if (/^https?:\/\//i.test(trimmed)) {
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(trimmed);
    } catch {
      return null;
    }

    const rawCodeParam = parsedUrl.searchParams.get("code")?.trim() || "";
    if (!rawCodeParam) return null;

    const { code, fragmentState: codeFragmentState } = splitCodeAndFragment(rawCodeParam);
    if (!code) return null;

    const queryState = parsedUrl.searchParams.get("state")?.trim() || "";
    const hashState = parsedUrl.hash ? parsedUrl.hash.replace(/^#/, "").trim() : "";

    const states = [queryState, codeFragmentState || "", hashState].filter(Boolean);
    if (states.length > 1 && new Set(states).size > 1) {
      return null;
    }

    const effectiveState = states[0];
    return effectiveState ? { code, state: effectiveState } : { code };
  }

  const { code, fragmentState } = splitCodeAndFragment(trimmed);
  if (!code) return null;
  return fragmentState ? { code, state: fragmentState } : { code };
}
