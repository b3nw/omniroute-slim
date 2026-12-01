// #39 — typed-decision models on the chat endpoints fail fast with a client 400.
//
// Two layers: handleChat (shared by /v1/chat/completions, /v1/messages, /v1/responses and
// /v1/completions) refuses decisions-only targets before policy and credential selection,
// and chatCore turns getExecutor()'s status-400 refusal into a 400 error result instead of
// letting it unwind into an unhandled HTTP 500.
import test from "node:test";
import assert from "node:assert/strict";

import { createChatPipelineHarness } from "../integration/_chatPipelineHarness.ts";
import { resolveChatExecutor } from "../../open-sse/handlers/chatCore/chatExecutorRejection.ts";
import { getExecutor } from "../../open-sse/executors/index.ts";

const harness = await createChatPipelineHarness("chat-decisions-model-400");
const { buildRequest, combosDb, handleChat, resetStorage } = harness as {
  buildRequest: (opts: { body: unknown }) => Request;
  combosDb: { createCombo: (data: Record<string, unknown>) => Promise<unknown> };
  handleChat: (req: Request) => Promise<Response>;
  resetStorage: () => void | Promise<void>;
};

test.beforeEach(async () => {
  await resetStorage();
});

test.after(() => {
  harness.cleanup?.();
});

async function chat(model: string) {
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = async (...args: Parameters<typeof originalFetch>) => {
    fetchCalls++;
    return originalFetch(...args);
  };
  try {
    const response = await handleChat(
      buildRequest({ body: { model, messages: [{ role: "user", content: "hi" }] } })
    );
    const payload = (await response.json()) as { error?: { message?: string } };
    return { status: response.status, message: payload.error?.message ?? "", fetchCalls };
  } finally {
    globalThis.fetch = originalFetch;
  }
}

test("a decisions-only TypeSafe model is a 400 pointing at /v1/systemone, without credentials", async () => {
  for (const model of ["typesafe/jev-latest", "TypeSafe/jev-1.13"]) {
    const result = await chat(model);
    assert.equal(result.status, 400, `${model}: ${result.message}`);
    assert.match(result.message, /\/v1\/systemone/);
    assert.equal(result.fetchCalls, 0, "no upstream call");
  }
});

test("Gemini Decision 1 on chat is a 400 pointing at /v1/decisions", async () => {
  for (const model of ["gemini/gemini-decision-1", "gemini-decision-1"]) {
    const result = await chat(model);
    assert.equal(result.status, 400, `${model}: ${result.message}`);
    assert.match(result.message, /requires POST \/v1\/decisions/);
    assert.equal(result.fetchCalls, 0);
  }
});

test("an exact stored combo named like a decisions model still routes as a combo", async () => {
  await combosDb.createCombo({
    name: "typesafe/jev-latest",
    models: ["openai/gpt-4o-mini"],
    strategy: "priority",
  });
  const result = await chat("typesafe/jev-latest");
  assert.doesNotMatch(result.message, /System One decisions provider/);
});

test("resolveChatExecutor maps getExecutor's 400 refusal to a 400 error result", async () => {
  const refused = await resolveChatExecutor(() => getExecutor("typesafe"));
  assert.equal(refused.executor, null);
  assert.equal(refused.rejection?.status, 400);
  assert.match(refused.rejection?.error ?? "", /\/v1\/systemone/);
  const body = (await refused.rejection!.response.json()) as { error: { type: string } };
  assert.equal(body.error.type, "invalid_request_error");

  const ok = await resolveChatExecutor(async () => "executor");
  assert.deepEqual(ok, { executor: "executor", rejection: null });

  await assert.rejects(
    resolveChatExecutor(async () => {
      throw new Error("boom");
    }),
    /boom/,
    "non-400 failures still propagate"
  );
});
