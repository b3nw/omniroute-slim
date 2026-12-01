import type { RegistryEntry } from "../../shared.ts";
import { mistralProvider } from "../mistral/index.ts";

/**
 * Mistral (Vibe) — a Vibe-scoped API key routed through MistralVibeExecutor, which
 * emulates the official Vibe CLI wire fingerprint so usage keeps drawing from the Vibe
 * allowance (#57). Same upstream as `mistral`; kept a separate provider (and out of
 * PROVIDER_CONNECTION_FAMILY_ALIASES) so Vibe keys never mix with Studio/API keys.
 */
export const mistralVibeProvider: RegistryEntry = {
  id: "mistral-vibe",
  alias: "mistral-vibe",
  format: "openai",
  executor: "mistral-vibe",
  baseUrl: "https://api.mistral.ai/v1/chat/completions",
  authType: "apikey",
  authHeader: "bearer",
  models: [
    // Vibe catalog aliases the CLI itself requests (vibe_schema.py).
    { id: "mistral-vibe-cli-latest", name: "Mistral Vibe CLI" },
    { id: "mistral-vibe-cli-with-tools", name: "Mistral Vibe CLI (with tools)" },
    ...mistralProvider.models,
  ],
};
