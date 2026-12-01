import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";
import { makeManagementSessionRequest } from "../../helpers/managementSession.ts";

// DATA_DIR must be set before the DB core module evaluates its singleton.
const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-intel-overrides-"));
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.DISABLE_SQLITE_AUTO_BACKUP = "true";

const core = await import("../../../src/lib/db/core.ts");
const settingsDb = await import("../../../src/lib/db/settings.ts");
const modelIntelligenceDb = await import("../../../src/lib/db/modelIntelligence.ts");
const taskFitness = await import("../../../open-sse/services/autoCombo/taskFitness.ts");
const autoStrategy = await import("../../../open-sse/services/combo/autoStrategy.ts");
const autoEngine = await import("../../../open-sse/services/autoCombo/engine.ts");
const pipelineRouter = await import("../../../open-sse/services/autoCombo/pipelineRouter.ts");
const overridesRoute = await import("../../../src/app/api/intelligence/overrides/route.ts");
import type {
  AutoProviderCandidate,
  ResolvedComboTarget,
} from "../../../open-sse/services/combo/types.ts";
import type {
  ProviderCandidate,
  ScoringWeights,
} from "../../../open-sse/services/autoCombo/scoring.ts";

const ORIGINAL_INITIAL_PASSWORD = process.env.INITIAL_PASSWORD;
const URL_BASE = "http://localhost/api/intelligence/overrides";

async function resetStorage() {
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  fs.mkdirSync(TEST_DATA_DIR, { recursive: true });
  taskFitness.invalidateFitnessCache();
}

function asNextRequest(request: Request): NextRequest {
  return new NextRequest(request);
}

test.beforeEach(async () => {
  await resetStorage();
});

test.after(() => {
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  if (ORIGINAL_INITIAL_PASSWORD === undefined) delete process.env.INITIAL_PASSWORD;
  else process.env.INITIAL_PASSWORD = ORIGINAL_INITIAL_PASSWORD;
});

async function postOverride(body: unknown) {
  return overridesRoute.POST(
    asNextRequest(
      await makeManagementSessionRequest(URL_BASE, { method: "POST", body: body as never })
    )
  );
}

test("POST and DELETE reject an unauthenticated request with 401", async () => {
  process.env.INITIAL_PASSWORD = "intel-overrides-route-test-password";
  await settingsDb.updateSettings({ requireLogin: true });

  const post = await overridesRoute.POST(
    asNextRequest(
      new Request(URL_BASE, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "gpt-4o", category: "coding", score: 0.5 }),
      })
    )
  );
  assert.equal(post.status, 401);

  const del = await overridesRoute.DELETE(
    asNextRequest(new Request(`${URL_BASE}?model=gpt-4o&category=coding`, { method: "DELETE" }))
  );
  assert.equal(del.status, 401);
  assert.equal(modelIntelligenceDb.listModelIntelligence({ source: "user_override" }).length, 0);
});

test("POST returns 400 for a non-JSON body", async () => {
  const res = await overridesRoute.POST(
    asNextRequest(
      await makeManagementSessionRequest(URL_BASE, {
        method: "POST",
        body: "not-json{",
        headers: { "content-type": "application/json" },
      })
    )
  );
  assert.equal(res.status, 400);
});

test("POST returns 400 when the Zod schema rejects the body", async () => {
  for (const bad of [
    { model: "gpt-4o", category: "coding", score: 1.5 },
    { model: "gpt-4o", category: "not-a-category", score: 0.5 },
    { model: "   ", category: "coding", score: 0.5 },
    { model: "gpt-4o", category: "coding", score: 0.5, extra: true },
  ]) {
    const res = await postOverride(bad);
    assert.equal(res.status, 400, JSON.stringify(bad));
  }
  assert.equal(modelIntelligenceDb.listModelIntelligence({ source: "user_override" }).length, 0);
});

test("POST persists a user_override row and invalidates the fitness cache", async () => {
  // Prime the lookup cache with a miss so a stale cache would be observable.
  const before = taskFitness.getTaskFitnessWithSource("Override-Probe-Model", "coding");
  assert.notEqual(before.source, "user_override");

  const res = await postOverride({
    model: "  Override-Probe-Model ",
    category: "coding",
    score: 0.31,
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.success, true);
  assert.deepEqual(body.entry, {
    model: "override-probe-model",
    category: "coding",
    score: 0.31,
    source: "user_override",
    expiresAt: null,
  });

  const row = modelIntelligenceDb.getModelIntelligenceBySource(
    "override-probe-model",
    "user_override",
    "coding"
  );
  assert.equal(row?.score, 0.31);

  const after = taskFitness.getTaskFitnessWithSource("override-probe-model", "coding");
  assert.deepEqual(after, { score: 0.31, source: "user_override" });
});

test("DELETE removes the override (query params), reports deleted, and falls back", async () => {
  await postOverride({ model: "override-probe-model", category: "coding", score: 0.31 });
  assert.equal(
    taskFitness.getTaskFitnessWithSource("override-probe-model", "coding").source,
    "user_override"
  );

  const res = await overridesRoute.DELETE(
    asNextRequest(
      await makeManagementSessionRequest(`${URL_BASE}?model=Override-Probe-Model&category=coding`, {
        method: "DELETE",
      })
    )
  );
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { success: true, deleted: true });
  assert.notEqual(
    taskFitness.getTaskFitnessWithSource("override-probe-model", "coding").source,
    "user_override"
  );

  const again = await overridesRoute.DELETE(
    asNextRequest(
      await makeManagementSessionRequest(`${URL_BASE}?model=override-probe-model&category=coding`, {
        method: "DELETE",
      })
    )
  );
  assert.deepEqual(await again.json(), { success: true, deleted: false });
});

test("DELETE accepts a JSON body and returns 400 when model/category are missing", async () => {
  await postOverride({ model: "override-probe-model", category: "review", score: 0.2 });

  const viaBody = await overridesRoute.DELETE(
    asNextRequest(
      await makeManagementSessionRequest(URL_BASE, {
        method: "DELETE",
        body: { model: "override-probe-model", category: "review" },
      })
    )
  );
  assert.equal(viaBody.status, 200);
  assert.deepEqual(await viaBody.json(), { success: true, deleted: true });

  const missing = await overridesRoute.DELETE(
    asNextRequest(
      await makeManagementSessionRequest(`${URL_BASE}?model=only-model`, { method: "DELETE" })
    )
  );
  assert.equal(missing.status, 400);

  const invalidCategory = await overridesRoute.DELETE(
    asNextRequest(
      await makeManagementSessionRequest(
        `${URL_BASE}?model=override-probe-model&category=not-a-category`,
        { method: "DELETE" }
      )
    )
  );
  assert.equal(invalidCategory.status, 400);
});

test("POST and DELETE canonicalize routing/intent aliases to stored intelligence categories", async () => {
  const postCode = await postOverride({
    model: "alias-probe-model",
    category: "  CODE ",
    score: 0.94,
  });
  assert.equal(postCode.status, 200);
  const codeBody = await postCode.json();
  assert.equal(codeBody.entry.category, "coding");
  assert.deepEqual(taskFitness.getTaskFitnessWithSource("alias-probe-model", "coding"), {
    score: 0.94,
    source: "user_override",
  });
  assert.deepEqual(taskFitness.getTaskFitnessWithSource("alias-probe-model", "code"), {
    score: 0.94,
    source: "user_override",
  });

  const postReasoning = await postOverride({
    model: "alias-probe-model",
    category: "reasoning",
    score: 0.91,
  });
  assert.equal(postReasoning.status, 200);
  assert.equal((await postReasoning.json()).entry.category, "analysis");
  assert.deepEqual(taskFitness.getTaskFitnessWithSource("alias-probe-model", "math"), {
    score: 0.91,
    source: "user_override",
  });

  const postGeneral = await postOverride({
    model: "alias-probe-model",
    category: "general",
    score: 0.83,
  });
  assert.equal(postGeneral.status, 200);
  assert.equal((await postGeneral.json()).entry.category, "default");
  for (const alias of ["simple", "medium", "creative", "general", "default"]) {
    assert.deepEqual(taskFitness.getTaskFitnessWithSource("alias-probe-model", alias), {
      score: 0.83,
      source: "user_override",
    });
  }

  const delViaAlias = await overridesRoute.DELETE(
    asNextRequest(
      await makeManagementSessionRequest(`${URL_BASE}?model=alias-probe-model&category=code`, {
        method: "DELETE",
      })
    )
  );
  assert.equal(delViaAlias.status, 200);
  assert.deepEqual(await delViaAlias.json(), { success: true, deleted: true });
  assert.notEqual(
    taskFitness.getTaskFitnessWithSource("alias-probe-model", "coding").source,
    "user_override"
  );
});

test("persisted models_dev_tier rows resolve through routing task aliases (code/reasoning/math/simple/general)", () => {
  const entries = modelIntelligenceDb.buildModelsDevTierEntries({
    "tier-alias-probe": { tool_call: true, reasoning: true, limit_context: 200000 },
  });
  modelIntelligenceDb.applyModelsDevTierRefresh(entries);

  assert.deepEqual(taskFitness.getTaskFitnessWithSource("tier-alias-probe", "code"), {
    score: 0.92,
    source: "models_dev_tier",
  });
  assert.deepEqual(taskFitness.getTaskFitnessWithSource("tier-alias-probe", "reasoning"), {
    score: 0.95,
    source: "models_dev_tier",
  });
  assert.deepEqual(taskFitness.getTaskFitnessWithSource("tier-alias-probe", "math"), {
    score: 0.95,
    source: "models_dev_tier",
  });
  assert.deepEqual(taskFitness.getTaskFitnessWithSource("tier-alias-probe", "simple"), {
    score: 0.85,
    source: "models_dev_tier",
  });
  assert.deepEqual(taskFitness.getTaskFitnessWithSource("tier-alias-probe", "general"), {
    score: 0.85,
    source: "models_dev_tier",
  });
});

const taskFitOnlyWeights: ScoringWeights = {
  quota: 0,
  health: 0,
  costInv: 0,
  latencyInv: 0,
  taskFit: 1,
  stability: 0,
  tierPriority: 0,
  tierAffinity: 0,
  specificityMatch: 0,
  contextAffinity: 0,
  resetWindowAffinity: 0,
  connectionDensity: 0,
};

function makeTarget(provider: string, model: string): ResolvedComboTarget {
  return {
    kind: "model",
    stepId: `${provider}-${model}`,
    executionKey: `${provider}/${model}`,
    modelStr: `${provider}/${model}`,
    provider,
    providerId: null,
    connectionId: `conn-${provider}`,
  } as ResolvedComboTarget;
}

function makeAutoCandidate(provider: string, model: string): AutoProviderCandidate {
  return {
    provider,
    model,
    stepId: `${provider}-${model}`,
    executionKey: `${provider}/${model}`,
    modelStr: `${provider}/${model}`,
    connectionId: `conn-${provider}`,
    quotaRemaining: 100,
    quotaTotal: 100,
    circuitBreakerState: "CLOSED",
    costPer1MTokens: 1,
    p95LatencyMs: 500,
    latencyStdDev: 10,
    errorRate: 0,
    resetWindowAffinity: 0.5,
    connectionPoolSize: 1,
  } as AutoProviderCandidate;
}

test("POST/DELETE overrides drive live scoreAutoTargets ranking across intent, null/general, and explicit categories", async () => {
  assert.equal(autoStrategy.mapIntentToTaskType("code"), "coding");
  assert.equal(autoStrategy.mapIntentToTaskType("reasoning"), "analysis");
  assert.equal(autoStrategy.mapIntentToTaskType("math"), "analysis");
  assert.equal(autoStrategy.mapIntentToTaskType("simple"), "default");

  const targets = [
    makeTarget("prov-a", "route-alpha-model"),
    makeTarget("prov-b", "route-beta-model"),
  ];
  const candidates = [
    makeAutoCandidate("prov-a", "route-alpha-model"),
    makeAutoCandidate("prov-b", "route-beta-model"),
  ];

  await postOverride({ model: "route-alpha-model", category: "coding", score: 0.96 });
  await postOverride({ model: "route-beta-model", category: "coding", score: 0.25 });

  const codingRanked = autoStrategy.scoreAutoTargets(
    targets,
    candidates,
    autoStrategy.mapIntentToTaskType("code"),
    taskFitOnlyWeights
  );
  assert.equal(codingRanked[0].target.modelStr, "prov-a/route-alpha-model");

  // Null taskType (previously passed "general") must hit canonical "default" overrides.
  await postOverride({ model: "route-alpha-model", category: "default", score: 0.2 });
  await postOverride({ model: "route-beta-model", category: "default", score: 0.91 });
  const defaultRanked = autoStrategy.scoreAutoTargets(
    targets,
    candidates,
    null,
    taskFitOnlyWeights
  );
  assert.equal(defaultRanked[0].target.modelStr, "prov-b/route-beta-model");

  // Explicit category override ("review") applies when caller passes "review".
  await postOverride({ model: "route-alpha-model", category: "review", score: 0.88 });
  await postOverride({ model: "route-beta-model", category: "review", score: 0.35 });
  const reviewRanked = autoStrategy.scoreAutoTargets(
    targets,
    candidates,
    "review",
    taskFitOnlyWeights
  );
  assert.equal(reviewRanked[0].target.modelStr, "prov-a/route-alpha-model");
});

test("POST/DELETE overrides drive live selectProvider with prompt intent classification", async () => {
  const pool: ProviderCandidate[] = [
    {
      provider: "prov-a",
      model: "engine-alpha-model",
      quotaRemaining: 100,
      quotaTotal: 100,
      circuitBreakerState: "CLOSED",
      costPer1MTokens: 2,
      p95LatencyMs: 500,
      latencyStdDev: 10,
      errorRate: 0,
    },
    {
      provider: "prov-b",
      model: "engine-beta-model",
      quotaRemaining: 100,
      quotaTotal: 100,
      circuitBreakerState: "CLOSED",
      costPer1MTokens: 2,
      p95LatencyMs: 500,
      latencyStdDev: 10,
      errorRate: 0,
    },
  ];
  const config = {
    id: "intel-override-e2e",
    name: "intel-override-e2e",
    type: "auto" as const,
    candidatePool: [],
    weights: taskFitOnlyWeights,
    explorationRate: 0,
  };

  // POST canonical "coding" overrides; selectProvider infers raw "code" intent from prompt.
  // Scores stay above SelfHealingManager's 0.2 exclusion threshold so both providers remain healthy.
  await postOverride({ model: "engine-alpha-model", category: "coding", score: 0.35 });
  await postOverride({ model: "engine-beta-model", category: "coding", score: 0.98 });

  const codeSelection = autoEngine.selectProvider(config, pool, "default", [
    { role: "user", content: "Refactor this TypeScript function and optimize the algorithm." },
  ]);
  assert.equal(codeSelection.model, "engine-beta-model");

  // POST "reasoning" alias (stored as "analysis"); selectProvider infers "reasoning" intent.
  await postOverride({ model: "engine-alpha-model", category: "reasoning", score: 0.97 });
  await postOverride({ model: "engine-beta-model", category: "analysis", score: 0.35 });

  const reasoningSelection = autoEngine.selectProvider(config, pool, "default", [
    { role: "user", content: "Prove this theorem step by step using formal logic and deduction." },
  ]);
  assert.equal(reasoningSelection.model, "engine-alpha-model");

  // DELETE via alias ("code" -> "coding") drops beta's 0.98 override back to neutral 0.5,
  // flipping the coding winner after raising alpha's override.
  await postOverride({ model: "engine-alpha-model", category: "coding", score: 0.85 });
  const delBeta = await overridesRoute.DELETE(
    asNextRequest(
      await makeManagementSessionRequest(`${URL_BASE}?model=engine-beta-model&category=code`, {
        method: "DELETE",
      })
    )
  );
  assert.equal(delBeta.status, 200);
  const postDeleteCodeSelection = autoEngine.selectProvider(config, pool, "default", [
    { role: "user", content: "Refactor this TypeScript function and optimize the algorithm." },
  ]);
  assert.equal(postDeleteCodeSelection.model, "engine-alpha-model");
});

test("POST overrides drive live handlePipelineCombo stage model selection for code and reasoning prompts", async () => {
  const log = { info: () => {}, warn: () => {}, error: () => {} };
  const settings = {
    pipeline_enabled: true,
    skip_pipeline_for_tokens_under: 10,
    max_reflection_loops: 0,
  };
  const combo = {
    name: "pipeline-override-combo",
    models: [{ model: "pipe-alpha-model" }, { model: "pipe-beta-model" }],
    strategy: "priority",
    config: { pipeline_enabled: true },
  };

  const runCodePipeline = async () => {
    const selectedModels: string[] = [];
    await pipelineRouter.handlePipelineCombo({
      body: {
        model: "pipeline-override-combo",
        stream: false,
        messages: [
          {
            role: "user",
            content:
              "Write a TypeScript function to implement binary search with full error handling and edge case checks for empty arrays.",
          },
        ],
      },
      combo,
      handleChatCore: async (_body, modelStr) => {
        if (modelStr) selectedModels.push(modelStr);
        const passJson = JSON.stringify({ status: "pass", confirmation: "ok" });
        return new Response(
          JSON.stringify({
            choices: [{ message: { role: "assistant", content: passJson }, index: 0 }],
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      },
      log,
      settings,
    });
    return selectedModels;
  };

  // Code pipeline stages: plan (best-reasoning >= 0.85), execute (cheapest <= 0.75), reflect (moderate 0.6..0.9).
  await postOverride({ model: "pipe-alpha-model", category: "coding", score: 0.96 });
  await postOverride({ model: "pipe-beta-model", category: "coding", score: 0.68 });
  const firstRun = await runCodePipeline();
  assert.equal(firstRun[0], "pipe-alpha-model", "plan (best-reasoning) should pick 0.96 override");
  assert.equal(firstRun[1], "pipe-beta-model", "execute (cheapest) should pick 0.68 override");

  // Flip the coding overrides via POST and verify live pipeline routing flips with them.
  await postOverride({ model: "pipe-alpha-model", category: "coding", score: 0.66 });
  await postOverride({ model: "pipe-beta-model", category: "coding", score: 0.97 });
  const secondRun = await runCodePipeline();
  assert.equal(secondRun[0], "pipe-beta-model", "plan should flip to pipe-beta-model");
  assert.equal(secondRun[1], "pipe-alpha-model", "execute should flip to pipe-alpha-model");

  // Reasoning prompt ("reasoning" -> "analysis") honors "analysis" override on execute (best-reasoning).
  await postOverride({ model: "pipe-alpha-model", category: "analysis", score: 0.95 });
  await postOverride({ model: "pipe-beta-model", category: "analysis", score: 0.62 });
  const reasoningModels: string[] = [];
  await pipelineRouter.handlePipelineCombo({
    body: {
      model: "pipeline-override-combo",
      stream: false,
      messages: [
        {
          role: "user",
          content:
            "Prove the convergence of this series step by step using mathematical induction and formal logic derivation for the theorem.",
        },
      ],
    },
    combo,
    handleChatCore: async (_body, modelStr) => {
      if (modelStr) reasoningModels.push(modelStr);
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                role: "assistant",
                content: JSON.stringify({ status: "pass", confirmation: "ok" }),
              },
              index: 0,
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    },
    log,
    settings,
  });
  assert.equal(
    reasoningModels[0],
    "pipe-alpha-model",
    "reasoning execute (best-reasoning) should pick the analysis-overridden model"
  );
});
