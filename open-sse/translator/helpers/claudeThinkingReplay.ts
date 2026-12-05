// Thinking-block replay rules for Claude-format upstreams (#71 / GitHub #60).
//
// DEFAULT_THINKING_CLAUDE_SIGNATURE is an encrypted blob captured from a foreign
// session. Anthropic verifies `thinking.signature` and `redacted_thinking.data`, so
// the blob must never be replayed as either: it is recognised here only to be dropped.
import { DEFAULT_THINKING_CLAUDE_SIGNATURE } from "../../config/defaultThinkingSignature.ts";
import { getModelTargetFormat } from "../../config/providerModels.ts";

type BlockLike = { type?: unknown; signature?: unknown; data?: unknown } | null | undefined;
type MessageLike = { role?: unknown; content?: unknown } | null | undefined;

/** Providers that front Anthropic's own Messages API (OAuth, API key, compatible). */
export function isAnthropicSignatureProvider(provider: string | null | undefined): boolean {
  return (
    provider === "claude" ||
    provider === "anthropic" ||
    (typeof provider === "string" && provider.startsWith("anthropic-compatible-"))
  );
}

/**
 * True when the upstream validates thinking signatures. Mixed-format providers count
 * when the routed model targets the Claude format (#4479). Kimi Code speaks the Claude
 * shape but takes plain thinking text instead.
 */
export function validatesClaudeThinkingSignatures(
  provider: string | null | undefined,
  model: string | null | undefined
): boolean {
  if (!provider || provider === "kimi-coding" || provider === "kimi-coding-apikey") return false;
  if (isAnthropicSignatureProvider(provider)) return true;
  return !!model && getModelTargetFormat(provider, model) === "claude";
}

export function isThinkingBlock(block: BlockLike): boolean {
  return block?.type === "thinking" || block?.type === "redacted_thinking";
}

/** A thinking block carrying a real upstream signature/data — never empty, never the placeholder. */
export function hasReplayableThinkingSignature(block: BlockLike): boolean {
  const proof =
    block?.type === "thinking"
      ? block.signature
      : block?.type === "redacted_thinking"
        ? block.data
        : undefined;
  return (
    typeof proof === "string" && proof.length > 0 && proof !== DEFAULT_THINKING_CLAUDE_SIGNATURE
  );
}

/** Whether the latest assistant turn calls a tool without any thinking block in front. */
export function finalToolUseTurnLacksThinking(messages: MessageLike[]): boolean {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message?.role !== "assistant") continue;
    const content = Array.isArray(message.content) ? (message.content as BlockLike[]) : [];
    return content.some((b) => b?.type === "tool_use") && !content.some(isThinkingBlock);
  }
  return false;
}

/**
 * With manual thinking (`type: "enabled"`) Anthropic requires the final assistant
 * tool_use turn to open with a genuine thinking block. When history cannot supply
 * one, turn manual thinking off for this request instead of fabricating a block.
 * Adaptive thinking has no such requirement and is left alone.
 */
export function disableManualThinkingWithoutFinalThinking(body: {
  thinking?: Record<string, unknown> | null;
  messages?: unknown;
}): void {
  if (body.thinking?.type !== "enabled" || !Array.isArray(body.messages)) return;
  if (finalToolUseTurnLacksThinking(body.messages as MessageLike[])) delete body.thinking;
}
