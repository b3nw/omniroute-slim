/**
 * Mistral Vibe CLI wire identity (#57).
 *
 * The official CLI (`mistralai/mistral-vibe`, Apache-2.0) identifies its API-key
 * completions with a fixed User-Agent (`vibe/utils/http.py`) and a completion-body
 * `metadata` attribution block (`vibe/app_server/_completion_attribution.py`) that routes
 * the request into the Vibe request marts. This module holds the version pin and the
 * static attribution values; `open-sse/executors/mistralVibe.ts` applies them at egress.
 *
 * Version resolution mirrors gemini-cli: Client Version Modes registry (manual/automatic)
 * → `MISTRAL_VIBE_CLI_VERSION` env override → compiled pin.
 */
import { getActiveClientVersion, isSafeClientVersion } from "@/lib/client-versions/registry";

/** Upstream release the emulated wire fingerprint was captured from (PyPI `mistral-vibe`). */
export const MISTRAL_VIBE_CLI_VERSION_PIN = "3.1.4";
export const MISTRAL_VIBE_CLI_VERSION_ENV = "MISTRAL_VIBE_CLI_VERSION";

/** `vibe/core/telemetry/types.py` — the Vibe Code billing attribution markers. */
export const MISTRAL_VIBE_CALL_SOURCE = "vibe_code";
export const MISTRAL_VIBE_HOST_KIND = "local";
export const MISTRAL_VIBE_AGENT_ENTRYPOINT = "cli";
/** `vibe/cli-rust/src/startup/mod.rs` — the Rust CLI client name. */
export const MISTRAL_VIBE_CLIENT_NAME = "vibe_rs";
export const MISTRAL_VIBE_DEFAULT_CALL_TYPE = "main_call";
/** `_completion_attribution.py` call types; anything else falls back to `main_call`. */
export const MISTRAL_VIBE_CALL_TYPES: ReadonlySet<string> = new Set([
  "main_call",
  "secondary_call",
  "title_generation",
]);

export function getMistralVibeClientVersion(): string {
  const dynamic = getActiveClientVersion("mistral-vibe");
  if (dynamic) return dynamic;
  const env = process.env[MISTRAL_VIBE_CLI_VERSION_ENV]?.trim();
  return isSafeClientVersion(env) ? env : MISTRAL_VIBE_CLI_VERSION_PIN;
}

export function getMistralVibeUserAgent(version = getMistralVibeClientVersion()): string {
  return `mistral-client-python/Mistral-Vibe/${version}`;
}
