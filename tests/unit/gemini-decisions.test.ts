/**
 * #20079 — native Google AI Studio Decisions (`gemini-decision-1`), ported for #39: the
 * wire schema, the Google transport (DI via `fetchImpl` / `transport`, never a patched
 * `globalThis.fetch`) and the non-chat model policy.
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  executeGeminiDecision,
  geminiDecisionInputTokens,
  geminiDecisionOutputTokens,
  GOOGLE_DECISIONS_URL,
} from "../../open-sse/handlers/geminiDecisions.ts";
import { geminiDecisionsSchema } from "../../src/shared/validation/schemas/geminiDecisions.ts";
import { validateBody } from "../../src/shared/validation/helpers.ts";
import {
  getModelEndpointDecision,
  isChatSelectableModel,
} from "../../open-sse/services/modelEndpointPolicy.ts";

const request = {
  model: "gemini/gemini-decision-1",
  input: "The customer received a cracked blue mug.",
  questions: {
    damaged: { type: "noul", instructions: "Was the product damaged?" },
    team: { type: "choice", instructions: "Which team?", criteria: { returns: "", sales: "" } },
    urgency: { type: "score", instructions: "How urgent?", criteria: ["low", "high"] },
  },
} as const;

test("validates all three question types together and both model identifiers", () => {
  assert.equal(geminiDecisionsSchema.safeParse(request).success, true);
  assert.equal(
    geminiDecisionsSchema.safeParse({ ...request, model: "gemini-decision-1" }).success,
    true
  );
});

test("rejects malformed, missing and incompatible questions", () => {
  for (const body of [
    { ...request, input: undefined },
    { ...request, questions: {} },
    { ...request, questions: { "space key": request.questions.damaged } },
    {
      ...request,
      questions: { choice: { type: "choice", instructions: "Choose", criteria: { only: "" } } },
    },
    {
      ...request,
      questions: { score: { type: "score", instructions: "Score", criteria: ["one"] } },
    },
    {
      ...request,
      questions: { a: { type: "noul", instructions: "X", criteria: { unknown: "Y" } } },
    },
    {
      ...request,
      questions: { c: { type: "choice", instructions: "X", criteria: { " lead": "", b: "" } } },
    },
    {
      ...request,
      questions: { c: { type: "choice", instructions: "X", criteria: { "a\u00a0b": "", b: "" } } },
    },
    { ...request, model: "gemini-3.8-flash" },
    { ...request, state: "unexpected System One field" },
  ]) {
    assert.equal(geminiDecisionsSchema.safeParse(body).success, false, JSON.stringify(body));
  }
});

test("validates native multimodal blocks and rejects unsafe media inputs", () => {
  assert.equal(
    geminiDecisionsSchema.safeParse({
      ...request,
      input: [
        { type: "text", text: "Check image of return\n" },
        { type: "image", mime_type: "image/png", data: "iVBORw0KGgo=", resolution: "low" },
        { type: "audio", mime_type: "audio/mp3", uri: "https://example.org/sample.mp3" },
        {
          type: "video",
          mime_type: "video/mp4",
          uri: "https://example.org/video.mp4",
          resolution: "high",
        },
        { type: "document", mime_type: "application/pdf", data: "JVBERi0=" },
      ],
    }).success,
    true
  );
  for (const input of [
    [{ type: "image", mime_type: "application/octet-stream", data: "YQ==" }],
    [{ type: "audio", mime_type: "audio/mp3", uri: "http://example.org/test.mp3" }],
    [{ type: "audio", mime_type: "audio/mp3", uri: "https://127.0.0.1/secrets" }],
    [{ type: "video", mime_type: "video/mp4", data: "bad base64" }],
    [
      {
        type: "document",
        mime_type: "application/pdf",
        data: "JVBERi0=",
        uri: "https://example.org/a.pdf",
      },
    ],
    [
      {
        type: "video",
        mime_type: "video/mp4",
        uri: "https://example.org/a.mp4",
        resolution: "ultra_high",
      },
    ],
    [{ type: "audio", mime_type: "audio/mp3", data: "YQ==", resolution: "low" }],
    [{ type: "text", text: "" }],
  ]) {
    assert.equal(geminiDecisionsSchema.safeParse({ ...request, input }).success, false);
  }
});

const ANSWER = {
  answers: {
    damaged: { type: "noul", noul: 0.97, confidence: 0.97 },
    team: {
      type: "choice",
      choice: "returns",
      probabilities: { returns: 0.9, sales: 0.1 },
      confidence: 0.9,
    },
    urgency: {
      type: "score",
      score: 0.8,
      probabilities: { "0": 0.2, "1": 0.8 },
      legend: { "0": "low", "1": "high" },
      confidence: 0.8,
    },
  },
  usage: {
    total_input_tokens: 123,
    input_tokens_by_modality: [{ modality: "text", tokens: 123 }],
    total_output_tokens: 4,
    total_tokens: 127,
  },
};

test("Google transport removes gateway prefix, sends x-goog-api-key, preserves usage and answers", async () => {
  let called = false;
  const fetchImpl = (async (url: RequestInfo | URL, init?: RequestInit) => {
    called = true;
    assert.equal(String(url), GOOGLE_DECISIONS_URL);
    assert.equal(new Headers(init?.headers).get("x-goog-api-key"), "test-secret");
    assert.equal(new Headers(init?.headers).get("authorization"), null);
    assert.equal(init?.redirect, "error");
    const outgoing = JSON.parse(String(init?.body));
    assert.equal(outgoing.model, "gemini-decision-1");
    assert.deepEqual(outgoing.questions, request.questions);
    assert.equal(outgoing.input, request.input);
    assert.equal(outgoing.state, undefined);
    return new Response(JSON.stringify(ANSWER), { status: 200 });
  }) as typeof fetch;
  const response = await executeGeminiDecision(request, "test-secret", { fetchImpl });
  assert.equal(called, true);
  assert.equal(response.status, 200);
  assert.equal(response.dispatched, true);
  assert.deepEqual(response.body, ANSWER);
  assert.equal(geminiDecisionInputTokens(response.body), 123);
  assert.equal(geminiDecisionOutputTokens(response.body), 4);
  assert.equal(response.timedOut, false);
  assert.ok(response.latencyMs >= 0);
});

test("a DecisionTransport seam receives the guarded init (timeout, redirect refusal)", async () => {
  const seen: Array<{ url: string; timeoutMs: number; redirect: string }> = [];
  const response = await executeGeminiDecision(request, "test-secret", {
    timeoutMs: 1_234,
    transport: async (url, init) => {
      seen.push({ url, timeoutMs: init.timeoutMs, redirect: init.redirect });
      return Response.json(ANSWER);
    },
  });
  assert.equal(response.status, 200);
  assert.deepEqual(seen, [{ url: GOOGLE_DECISIONS_URL, timeoutMs: 1_234, redirect: "error" }]);
});

test("429 is returned intact for account cooldown/selection with Retry-After", async () => {
  const response = await executeGeminiDecision(request, "test-secret", {
    fetchImpl: (async () =>
      new Response(JSON.stringify({ error: { code: 429, message: "Quota exceeded" } }), {
        status: 429,
        headers: { "Retry-After": "9" },
      })) as typeof fetch,
  });
  assert.equal(response.status, 429);
  assert.equal(response.headers.get("retry-after"), "9");
});

test("a non-JSON upstream error keeps its status", async () => {
  const response = await executeGeminiDecision(request, "test-secret", {
    fetchImpl: (async () =>
      new Response("<html>slow down</html>", { status: 429 })) as typeof fetch,
  });
  assert.equal(response.status, 429);
  assert.equal(response.body, null);
  assert.match(response.transportError ?? "", /HTTP 429/);
});

test("timeout aborts the Google request with deterministic 504", async () => {
  const response = await executeGeminiDecision(request, "test-secret", {
    timeoutMs: 100,
    fetchImpl: (async (_url: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          "abort",
          () => reject(new DOMException("Aborted", "AbortError")),
          { once: true }
        );
      })) as typeof fetch,
  });
  assert.equal(response.status, 504);
  assert.equal(response.timedOut, true);
});

test("a request aborted before dispatch is never sent", async () => {
  const controller = new AbortController();
  controller.abort();
  let called = false;
  const response = await executeGeminiDecision(request, "test-secret", {
    signal: controller.signal,
    fetchImpl: (async () => {
      called = true;
      return Response.json(ANSWER);
    }) as typeof fetch,
  });
  assert.equal(called, false);
  assert.equal(response.status, 499);
  assert.equal(response.dispatched, false);
});

test("decision model is not chat-selectable even with a stored synthetic chat endpoint", () => {
  for (const name of ["gemini-decision-1", "gemini/gemini-decision-1"]) {
    assert.deepEqual(getModelEndpointDecision("gemini", name, ["chat"]), {
      kind: "non-chat",
      chatSelectable: false,
      reason: "provider-policy",
    });
    assert.equal(isChatSelectableModel("gemini", { id: name }), false);
  }
  assert.equal(getModelEndpointDecision("gemini", "gemini-3.7-flash").chatSelectable, true);
});

test("Gemini rejects an oversized upstream response without a declared length", async () => {
  const result = await executeGeminiDecision(request, "test-secret", {
    fetchImpl: (async () => new Response("x".repeat(2 * 1024 * 1024 + 1))) as typeof fetch,
  });
  assert.equal(result.status, 502);
  assert.equal(result.body, null);
  assert.match(result.transportError ?? "", /size limit/);
});

/** Headers arrive, then the body never yields a byte. */
const stalledBody = (async () =>
  new Response(new ReadableStream<Uint8Array>({ start() {} }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  })) as typeof fetch;

test("a timeout after the response headers is a 504 timeout, not a 502 bad body", async () => {
  const result = await executeGeminiDecision(request, "test-secret", {
    timeoutMs: 100,
    fetchImpl: stalledBody,
  });
  assert.equal(result.status, 504);
  assert.equal(result.timedOut, true);
  assert.match(result.transportError ?? "", /timed out/);
});

test("a client cancellation after the response headers is a 499, not a 502", async () => {
  const controller = new AbortController();
  const pending = executeGeminiDecision(request, "test-secret", {
    signal: controller.signal,
    fetchImpl: stalledBody,
  });
  setTimeout(() => controller.abort(), 20);
  const result = await pending;
  assert.equal(result.status, 499);
  assert.equal(result.timedOut, false);
});

test("oversized collections are refused before any per-item validation", () => {
  const block = { type: "text", text: "x" };
  const noul = { type: "noul", instructions: "Q?" };
  const tooManyQuestions = Object.fromEntries(
    Array.from({ length: 1001 }, (_, i) => [`q${i}`, { type: "noul" }])
  );
  const cases: Array<[Record<string, unknown>, RegExp]> = [
    // Items are deliberately invalid: only the bound may be reported.
    [{ ...request, input: Array.from({ length: 1001 }, () => ({ bad: 1 })) }, /input/],
    [{ ...request, questions: tooManyQuestions }, /questions/],
    [
      { ...request, questions: { q: { ...noul, instructions: Array(101).fill({ bad: 1 }) } } },
      /instructions/,
    ],
    [
      {
        ...request,
        questions: { q: { type: "score", instructions: "Q", criteria: Array(256).fill(1) } },
      },
      /criteria/,
    ],
  ];
  for (const [body, pattern] of cases) {
    const result = geminiDecisionsSchema.safeParse(body);
    assert.equal(result.success, false);
    assert.equal(result.error?.issues.length, 1, "no per-item issues were collected");
    assert.match(result.error?.issues[0].message ?? "", pattern);
  }
  // The bounds themselves are inclusive.
  const atLimit = { ...request, input: Array(1000).fill(block) };
  assert.equal(geminiDecisionsSchema.safeParse(atLimit).success, true);
});

test("giant or unknown property names fail in stage 1 with a bounded error (#39 R4)", () => {
  // `"` doubles under JSON.stringify: the worst case for Zod's unrecognized-keys error.
  const giant = '"'.repeat(1_000_000);
  const noul = request.questions.damaged;
  const one = (question: Record<string, unknown>) => ({ ...request, questions: { q: question } });
  const cases: Array<[Record<string, unknown>, RegExp]> = [
    [{ ...request, [giant]: 1 }, /request body/],
    [{ ...request, input: { type: "text", text: "ok", [giant]: 1 } }, /input block/],
    [{ ...request, input: [{ type: "text", text: "ok" }, { [giant]: 1 }] }, /input block/],
    [{ ...request, questions: { ...request.questions, [giant]: noul } }, /questions/],
    [one({ ...noul, [giant]: 1 }), /question/],
    [one({ ...noul, instructions: [{ type: "text", text: "Q", [giant]: 1 }] }), /instruction/],
    [one({ ...noul, criteria: { [giant]: "x" } }), /criteria/],
    [one({ ...request.questions.team, criteria: { a: "", [giant]: "" } }), /criteria/],
    // Short unknown names stop in stage 1 too: no strict-union error lists them.
    [{ ...request, input: [{ type: "text", text: "ok", extra: 1 }] }, /unrecognized/],
    [one({ ...noul, criteria: { unknown: "Y" } }), /unrecognized/],
  ];
  for (const [body, pattern] of cases) {
    const result = geminiDecisionsSchema.safeParse(body);
    assert.equal(result.success, false);
    assert.equal(result.error?.issues.length, 1, "only the stage-1 issue was collected");
    assert.match(result.error?.issues[0].message ?? "", pattern);
    assert.ok((result.error?.message.length ?? 0) < 1024, "the error never copies the key");
    const validation = validateBody(geminiDecisionsSchema, body);
    assert.equal(validation.success, false);
    assert.ok(JSON.stringify(validation).length < 1024);
  }
  // Long string values are untouched.
  const longValue = { ...request, input: "x".repeat(2 * 1024 * 1024) };
  assert.equal(geminiDecisionsSchema.safeParse(longValue).success, true);
});

test("a 200 without an answers object is a 502", async () => {
  const result = await executeGeminiDecision(request, "test-secret", {
    fetchImpl: (async () => Response.json({ answers: [] })) as typeof fetch,
  });
  assert.equal(result.status, 502);
  assert.match(result.transportError ?? "", /lacks answers/);
});
