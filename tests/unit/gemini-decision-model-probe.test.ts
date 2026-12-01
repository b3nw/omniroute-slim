/**
 * #20648 (probe only, adapted for #39) — the dashboard model test probes Gemini Decision 1
 * on POST /v1/decisions instead of sending a chat completion.
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  decisionProbeBody,
  decisionProbeText,
  isGeminiDecisionProbe,
} from "../../src/lib/api/geminiDecisionProbe.ts";
import { geminiDecisionsSchema } from "../../src/shared/validation/schemas/geminiDecisions.ts";

const runner = await import("../../src/lib/api/modelTestRunner.ts");

test("selects only the Gemini Developer API decision model", () => {
  for (const model of ["gemini-decision-1", "gemini/gemini-decision-1"]) {
    assert.equal(isGeminiDecisionProbe("gemini", model), true);
  }
  assert.equal(isGeminiDecisionProbe("vertex", "gemini-decision-1"), false);
  assert.equal(isGeminiDecisionProbe("openai", "gpt-6-luna"), false);
  assert.equal(isGeminiDecisionProbe("gemini", "gemini-3-flash"), false);
});

test("reads the typed answer to the probe, including a zero score", () => {
  assert.equal(decisionProbeBody().questions.damaged.type, "noul");
  assert.equal(geminiDecisionsSchema.safeParse(decisionProbeBody()).success, true);
  assert.equal(decisionProbeText({ answers: { damaged: { type: "noul", noul: 0 } } }), "0");
  assert.equal(decisionProbeText({ answers: {} }), "");
  assert.equal(decisionProbeText({ error: "unavailable" }), "");
});

test("the probe targets POST /v1/decisions with the pinned connection, never chat", async () => {
  const request = runner.buildInternalDecisionRequest(new AbortController().signal, "conn-1");
  assert.equal(new URL(request.url).pathname, "/v1/decisions");
  assert.equal(request.headers.get("x-omniroute-connection"), "conn-1");
  assert.match(request.headers.get("authorization") ?? "", /^Bearer /);
  const body = await request.json();
  assert.equal(body.model, "gemini/gemini-decision-1");
});

test("decision-tagged models are never classified as chat probes", () => {
  const tagged = runner.detectTestKind("vendor/opaque", { supportedEndpoints: ["decisions"] });
  assert.equal(tagged.isDecisions, true);
  assert.equal(
    runner.detectTestKind("vendor/opaque", { apiFormat: "decisions" }).isDecisions,
    true
  );
  assert.equal(runner.detectTestKind("openai/gpt-4o", null).isDecisions, false);
});

test("a decision probe needs its typed answer even on a row tagged embeddings or rerank", () => {
  // classifyModelTestOutput's third argument is "empty output is acceptable": the runner
  // passes `!decision && (isEmbedding || isRerank)`, so an empty decision answer is "empty".
  assert.equal(runner.classifyModelTestOutput(false, "", false), "empty");
  assert.equal(runner.classifyModelTestOutput(false, "", true), "ok");
  assert.equal(runner.classifyModelTestOutput(true, "0", false), "timeout");
});

test("runSingleModelTest dispatches Gemini Decision 1 to /v1/decisions (pinned or not)", async () => {
  delete process.env.GEMINI_API_KEY;
  delete process.env.GOOGLE_API_KEY;
  for (const connectionId of [undefined, "conn-probe-pin"]) {
    const result = await runner.runSingleModelTest({
      providerId: "gemini",
      modelId: "gemini-decision-1",
      ...(connectionId ? { connectionId } : {}),
      timeoutMs: 5_000,
    });
    // No gemini credential exists: the native route answers "no eligible credentials" (503).
    // The chat route would have refused the model with its own 400 instead.
    assert.equal(result.httpStatus, 503, JSON.stringify(result));
    assert.doesNotMatch(result.error ?? "", /requires POST \/v1\/decisions/);
  }
});

test("a TypeSafe model is skipped (422) instead of being probed as chat", async () => {
  const result = await runner.runSingleModelTest({ providerId: "typesafe", modelId: "jev-latest" });
  assert.equal(result.httpStatus, 422);
  assert.equal(result.skipped, true);
  assert.match(result.error ?? "", /typed-decision/);
});
