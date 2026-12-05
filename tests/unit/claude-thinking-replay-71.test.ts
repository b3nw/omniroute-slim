/**
 * #71 / GitHub #60 — Claude thinking replay must never fabricate signatures.
 *
 * DEFAULT_THINKING_CLAUDE_SIGNATURE is an encrypted blob captured from somebody else's
 * session. Replaying it as `redacted_thinking.data` (or as a `thinking.signature`) is
 * foreign-session reasoning, and Anthropic rejects it. These tests drive the whole
 * OpenAI → Claude request path (translator + prepareClaudeRequest) and pin the final
 * outbound shape:
 *   - genuine signed thinking is preserved verbatim on every turn;
 *   - unsigned blocks and the placeholder blob are dropped, never rewritten;
 *   - adaptive thinking gets nothing injected;
 *   - manual thinking is disabled when the final tool_use turn has no genuine thinking;
 *   - non-Anthropic Claude-shape upstreams keep their plain-text thinking replay.
 */
import test from "node:test";
import assert from "node:assert/strict";

import { FORMATS } from "../../open-sse/translator/formats.ts";
import { translateRequest } from "../../open-sse/translator/index.ts";
import { prepareClaudeRequest } from "../../open-sse/translator/helpers/claudeHelper.ts";
import { DEFAULT_THINKING_CLAUDE_SIGNATURE } from "../../open-sse/config/defaultThinkingSignature.ts";
import { isAnthropicThinkingSignatureError } from "../../open-sse/handlers/chatCore/passthroughHelpers.ts";
import { clearReasoningCacheAll } from "../../open-sse/services/reasoningCache.ts";

type Block = Record<string, unknown>;
type Message = { role: string; content: Block[] };
type ClaudeBody = {
  messages: Message[];
  thinking?: Record<string, unknown>;
  [k: string]: unknown;
};

const PLACEHOLDER = DEFAULT_THINKING_CLAUDE_SIGNATURE;
const SIG_1 = "EqQBCkgIBxABGAIqQGenuineTurnOneSignature0000000000000000000000000001";
const SIG_2 = "EqQBCkgIBxABGAIqQGenuineTurnTwoSignature0000000000000000000000000002";
const REDACTED_DATA = "EmwKAhgBEgy3va3pzix/LafPsn4aDFIT2Xlxh0L5L8rLVyIwxtE3rAFBa8cr3qpPgenuine";
const MANUAL = { type: "enabled", budget_tokens: 4096 };
// OpenAI clients steer thinking with reasoning_effort; `body.thinking` is dropped by
// normalizeThinkingConfig on a tool-terminated history. "medium" maps to a manual budget.
const OPENAI_MANUAL = { reasoning_effort: "medium" };
const CLAUDE_MANUAL_MODEL = "claude-sonnet-4-5-20250929";
const CLAUDE_ADAPTIVE_MODEL = "claude-sonnet-5";

function call(id: string, name = "read_file") {
  return { id, type: "function", function: { name, arguments: '{"path":"a.ts"}' } };
}

function toolReply(id: string) {
  return { role: "tool", tool_call_id: id, content: `result for ${id}` };
}

/** Two completed tool turns, history carried only as OpenAI `reasoning_content`. */
function reasoningContentToolHistory() {
  return [
    { role: "user", content: "fix the bug" },
    {
      role: "assistant",
      content: null,
      reasoning_content: "look at a.ts",
      tool_calls: [call("c1")],
    },
    toolReply("c1"),
    { role: "assistant", content: null, reasoning_content: "now b.ts", tool_calls: [call("c2")] },
    toolReply("c2"),
  ];
}

function translate(
  body: Record<string, unknown>,
  provider = "claude",
  model = CLAUDE_MANUAL_MODEL
) {
  return translateRequest(
    FORMATS.OPENAI,
    FORMATS.CLAUDE,
    model,
    structuredClone({ max_tokens: 16000, ...body }),
    false,
    null,
    provider
  ) as ClaudeBody;
}

function assistants(body: ClaudeBody): Message[] {
  return body.messages.filter((m) => m.role === "assistant");
}

function thinkingBlocks(message: Message): Block[] {
  return message.content.filter((b) => b.type === "thinking" || b.type === "redacted_thinking");
}

function assertNoPlaceholder(body: unknown) {
  assert.equal(
    JSON.stringify(body).includes(PLACEHOLDER),
    false,
    "the foreign-session placeholder blob must never reach the upstream"
  );
}

test("OpenAI reasoning_content tool history + manual thinking: no placeholder, thinking disabled", () => {
  const out = translate({ ...OPENAI_MANUAL, messages: reasoningContentToolHistory() });

  assertNoPlaceholder(out);
  const turns = assistants(out);
  assert.equal(turns.length, 2, "both tool turns survive");
  for (const turn of turns) {
    assert.deepEqual(thinkingBlocks(turn), [], "no fabricated thinking/redacted_thinking block");
    assert.ok(turn.content.some((b) => b.type === "tool_use"), "tool_use kept");
  }
  assert.equal(
    out.thinking,
    undefined,
    "final tool_use turn has no genuine thinking, so manual thinking must be switched off"
  );
});

test("OpenAI reasoning_content tool history + adaptive thinking: nothing injected, adaptive kept", () => {
  const out = translate(
    { reasoning_effort: "high", messages: reasoningContentToolHistory() },
    "claude",
    CLAUDE_ADAPTIVE_MODEL
  );

  assertNoPlaceholder(out);
  for (const turn of assistants(out)) {
    assert.deepEqual(thinkingBlocks(turn), [], "adaptive thinking needs no precursor block");
  }
  assert.equal(out.thinking?.type, "adaptive", "adaptive thinking stays on");
});

test("genuine signed thinking is preserved verbatim on every turn and keeps manual thinking on", () => {
  const out = translate({
    ...OPENAI_MANUAL,
    messages: [
      { role: "user", content: "fix the bug" },
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "look at a.ts", signature: SIG_1 },
          { type: "redacted_thinking", data: REDACTED_DATA },
        ],
        tool_calls: [call("c1")],
      },
      toolReply("c1"),
      {
        role: "assistant",
        content: [{ type: "thinking", thinking: "now b.ts", signature: SIG_2 }],
        tool_calls: [call("c2")],
      },
      toolReply("c2"),
    ],
  });

  assertNoPlaceholder(out);
  const [older, latest] = assistants(out);
  assert.deepEqual(thinkingBlocks(older), [
    { type: "thinking", thinking: "look at a.ts", signature: SIG_1 },
    { type: "redacted_thinking", data: REDACTED_DATA },
  ]);
  assert.deepEqual(thinkingBlocks(latest), [
    { type: "thinking", thinking: "now b.ts", signature: SIG_2 },
  ]);
  assert.equal(latest.content[0].type, "thinking", "thinking still precedes tool_use");
  assert.equal(out.thinking?.type, "enabled", "a signed final tool turn keeps manual thinking");
});

test("placeholder-signed history is dropped, not replayed, and manual thinking is disabled", () => {
  const out = translate({
    ...OPENAI_MANUAL,
    messages: [
      { role: "user", content: "fix the bug" },
      {
        role: "assistant",
        content: [{ type: "thinking", thinking: "old", signature: PLACEHOLDER }],
        tool_calls: [call("c1")],
      },
      toolReply("c1"),
      {
        role: "assistant",
        content: [{ type: "redacted_thinking", data: PLACEHOLDER }],
        tool_calls: [call("c2")],
      },
      toolReply("c2"),
    ],
  });

  assertNoPlaceholder(out);
  for (const turn of assistants(out)) assert.deepEqual(thinkingBlocks(turn), []);
  assert.equal(out.thinking, undefined);
});

test("unsigned history is dropped; a signed final tool turn still keeps manual thinking", () => {
  const out = translate({
    ...OPENAI_MANUAL,
    messages: [
      { role: "user", content: "fix the bug" },
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "no sig" },
          { type: "thinking", thinking: "empty sig", signature: "" },
        ],
        reasoning_content: "older reasoning",
        tool_calls: [call("c1")],
      },
      toolReply("c1"),
      {
        role: "assistant",
        content: [{ type: "thinking", thinking: "now b.ts", signature: SIG_2 }],
        tool_calls: [call("c2")],
      },
      toolReply("c2"),
    ],
  });

  assertNoPlaceholder(out);
  const [older, latest] = assistants(out);
  assert.deepEqual(thinkingBlocks(older), [], "older unsigned turn gets nothing injected");
  assert.deepEqual(thinkingBlocks(latest), [
    { type: "thinking", thinking: "now b.ts", signature: SIG_2 },
  ]);
  assert.equal(out.thinking?.type, "enabled");
});

test("final text-only turn after reasoning_content tool history keeps manual thinking, injects nothing", () => {
  const out = translate({
    ...OPENAI_MANUAL,
    messages: [
      ...reasoningContentToolHistory(),
      { role: "assistant", content: "done", reasoning_content: "wrap up" },
      { role: "user", content: "thanks, now explain" },
    ],
  });

  assertNoPlaceholder(out);
  for (const turn of assistants(out)) assert.deepEqual(thinkingBlocks(turn), []);
  assert.equal(out.thinking?.type, "enabled", "older tool turns without thinking are allowed");
});

test("Claude-format history on Anthropic upstreams: signed blocks survive on every turn, placeholder dropped", () => {
  for (const provider of ["claude", "anthropic", "anthropic-compatible-x"]) {
    const body = {
      thinking: MANUAL,
      messages: [
        { role: "user", content: [{ type: "text", text: "hi" }] },
        {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "older", signature: SIG_1 },
            { type: "tool_use", id: "t1", name: "ls", input: {} },
          ],
        },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] },
        {
          role: "assistant",
          content: [
            { type: "redacted_thinking", data: PLACEHOLDER },
            { type: "thinking", thinking: "unsigned" },
            { type: "thinking", thinking: "latest", signature: SIG_2 },
            { type: "tool_use", id: "t2", name: "ls", input: {} },
          ],
        },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "t2", content: "ok" }] },
      ],
    };
    const out = prepareClaudeRequest(structuredClone(body), provider) as ClaudeBody;
    assertNoPlaceholder(out);
    const [older, latest] = assistants(out);
    assert.deepEqual(
      thinkingBlocks(older),
      [{ type: "thinking", thinking: "older", signature: SIG_1 }],
      `${provider}: older signed thinking preserved verbatim`
    );
    assert.deepEqual(
      thinkingBlocks(latest),
      [{ type: "thinking", thinking: "latest", signature: SIG_2 }],
      `${provider}: placeholder and unsigned blocks dropped from the latest turn`
    );
    assert.equal(out.thinking?.type, "enabled", `${provider}: signed final turn keeps thinking`);
  }
});

test("Claude-format tool turn without thinking: manual thinking disabled, adaptive untouched", () => {
  const messages = [
    { role: "user", content: [{ type: "text", text: "hi" }] },
    { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "ls", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] },
  ];
  const manual = prepareClaudeRequest(
    { thinking: MANUAL, messages: structuredClone(messages) },
    "claude"
  ) as ClaudeBody;
  assertNoPlaceholder(manual);
  assert.deepEqual(thinkingBlocks(assistants(manual)[0]), []);
  assert.equal(manual.thinking, undefined);

  const adaptive = prepareClaudeRequest(
    { thinking: { type: "adaptive" }, messages: structuredClone(messages) },
    "claude"
  ) as ClaudeBody;
  assertNoPlaceholder(adaptive);
  assert.deepEqual(thinkingBlocks(assistants(adaptive)[0]), []);
  assert.deepEqual(adaptive.thinking, { type: "adaptive" });
});

test("non-Anthropic Claude-shape upstream keeps plain-text thinking replay and manual thinking", () => {
  clearReasoningCacheAll();
  const out = translate(
    { ...OPENAI_MANUAL, messages: reasoningContentToolHistory() },
    "zai",
    "glm-5.1"
  );

  assertNoPlaceholder(out);
  const turns = assistants(out);
  assert.deepEqual(
    turns.map((turn) => thinkingBlocks(turn)),
    [
      [{ type: "thinking", thinking: "look at a.ts" }],
      [{ type: "thinking", thinking: "now b.ts" }],
    ],
    "real reasoning text replayed as plain thinking, no signature or data"
  );
  assert.equal(out.thinking?.type, "enabled", "non-Anthropic upstreams keep manual thinking");
});

test("Anthropic API-key provider gets one-shot signature recovery like claude", () => {
  const message = "messages.1.content.0: Invalid `signature` in `thinking` block";
  assert.equal(
    isAnthropicThinkingSignatureError({ provider: "anthropic", status: 400, message }),
    true
  );
  assert.equal(isAnthropicThinkingSignatureError({ provider: "zai", status: 400, message }), false);
});
