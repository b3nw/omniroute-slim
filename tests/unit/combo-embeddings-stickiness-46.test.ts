/**
 * Regression suite for Gitea Issue #46:
 *   1. Exempt `/v1/embeddings` from `sessionStickiness` and scope `.input`
 *      coercion in `normalizeStickinessMessages` strictly to `/v1/responses`.
 *   2. Enforce `stickinessRespectsDeclaredOrder` in `applySessionStickiness`
 *      and `resolveComboTargetPipeline` so `priority` combos never promote a
 *      lower-priority sticky fallback ahead of higher-priority declared steps.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import "../../open-sse/utils/setupPolyfill.ts";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-embed-stick-46-"));
const ORIGINAL_DATA_DIR = process.env.DATA_DIR;
process.env.DATA_DIR = TEST_DATA_DIR;

const { handleComboChat } = await import("../../open-sse/services/combo.ts");
const stick = await import("../../open-sse/services/combo/sessionStickiness.ts");
const { resolveComboTargetPipeline } =
  await import("../../open-sse/services/combo/targetResolution.ts");
const dbCore = await import("../../src/lib/db/core.ts");

function makeLog() {
  return { info() {}, warn() {}, debug() {}, error() {} } as never;
}

function makeTarget(
  connectionId: string | null,
  modelStr = `openai/gpt-4o-${connectionId ?? "unpinned"}`,
  provider = "openai"
): import("../../open-sse/services/combo/types.ts").ResolvedComboTarget {
  return {
    kind: "model",
    stepId: `step-${connectionId ?? "unpinned"}`,
    executionKey: `key-${connectionId ?? "unpinned"}`,
    modelStr,
    provider,
    providerId: provider,
    connectionId,
    weight: 1,
    label: null,
  };
}

function makePipelineDeps(
  overrides: Record<string, unknown> = {}
): import("../../open-sse/services/combo/targetResolution.ts").ResolveComboTargetPipelineDeps {
  return {
    body: { messages: [{ role: "user", content: "sticky-probe-prompt" }] },
    combo: {
      id: "combo-46",
      name: "combo-46",
      models: [
        {
          kind: "model",
          id: "step-1",
          provider: "openai",
          providerId: "openai",
          model: "gpt-4o-primary",
          connectionId: "conn-1",
        },
        {
          kind: "model",
          id: "step-2",
          provider: "openai",
          providerId: "openai",
          model: "gpt-4o-fallback",
          connectionId: "conn-2",
        },
        {
          kind: "model",
          id: "step-3",
          provider: "openai",
          providerId: "openai",
          model: "gpt-4o-tertiary",
          connectionId: "conn-3",
        },
      ],
      config: {},
    },
    strategy: "priority",
    config: {} as never,
    settings: { promptCacheAffinityEnabled: false },
    allCombos: null,
    relayOptions: null,
    signal: null,
    apiKeyAllowedConnections: null,
    log: makeLog(),
    resilienceSettings: { providerCooldown: { enabled: false } } as never,
    isModelAvailable: undefined,
    handleSingleModelWithTimeout: async () => new Response("{}"),
    buildAutoCandidates: async () => [],
    endpointPath: "/v1/chat/completions",
    ...overrides,
  } as never;
}

test.beforeEach(() => {
  stick.clearAllStickyBindings();
  stick.__setStickinessHeadroomFetcherForTests(async () => ({ util5h: 0.2, util7d: 0.2 }));
  stick.__setStickinessConnectionFetcherForTests(async () => undefined);
  stick.__setStickinessQuotaCheckerForTests(() => false);
});

test.after(() => {
  stick.clearAllStickyBindings();
  stick.__setStickinessHeadroomFetcherForTests(null);
  stick.__setStickinessConnectionFetcherForTests(null);
  stick.__setStickinessQuotaCheckerForTests(null);
  dbCore.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  if (ORIGINAL_DATA_DIR === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = ORIGINAL_DATA_DIR;
});

test("isEmbeddingsEndpointPath: matches embeddings endpoints and excludes chat/responses", () => {
  assert.equal(stick.isEmbeddingsEndpointPath("/v1/embeddings"), true);
  assert.equal(stick.isEmbeddingsEndpointPath("/v1/embeddings/"), true);
  assert.equal(stick.isEmbeddingsEndpointPath(" /V1/Embeddings/?foo=bar "), true);
  assert.equal(stick.isEmbeddingsEndpointPath("/v1/providers/gemini/embeddings"), true);
  assert.equal(stick.isEmbeddingsEndpointPath("embeddings"), true);

  assert.equal(stick.isEmbeddingsEndpointPath("/v1/responses"), false);
  assert.equal(stick.isEmbeddingsEndpointPath("/v1/chat/completions"), false);
  assert.equal(stick.isEmbeddingsEndpointPath("/v1/my-embeddings-proxy"), false);
  assert.equal(stick.isEmbeddingsEndpointPath(""), false);
  assert.equal(stick.isEmbeddingsEndpointPath(null), false);
  assert.equal(stick.isEmbeddingsEndpointPath(undefined), false);
});

test("Issue #46 repro: /v1/embeddings priority combo returns immediately to unpinned Step 1 after transient 429 failover to pinned Step 2", async () => {
  const combo = {
    name: "embeddings-default",
    strategy: "priority",
    config: { maxRetries: 0 },
    models: [
      {
        kind: "model",
        id: "step-gemini",
        provider: "gemini",
        providerId: "gemini",
        model: "gemini-embedding-2",
        connectionId: null,
      },
      {
        kind: "model",
        id: "step-ollama",
        provider: "ollama-local",
        providerId: "ollama-local",
        model: "nomic-embed-text",
        connectionId: "conn-ollama",
      },
    ],
  };

  // Pre-compute the combo-scoped messageHash that the buggy code used to bind on "healthcheck"
  const probe = await stick.applySessionStickiness(
    [
      makeTarget(null, "gemini/gemini-embedding-2", "gemini"),
      makeTarget("conn-ollama", "ollama-local/nomic-embed-text", "ollama-local"),
    ],
    [{ role: "user", content: "healthcheck" }],
    combo.name
  );
  assert.ok(probe.messageHash, "probe should derive the combo-scoped message hash");

  let step1ShouldFail = true;
  const dispatchBody = { model: combo.name, input: ["healthcheck"] };

  async function sendEmbeddingRequest() {
    const attemptedModels: string[] = [];
    const response = await handleComboChat({
      body: dispatchBody,
      combo,
      allCombos: [combo],
      endpointPath: "/v1/embeddings",
      isModelAvailable: async () => true,
      relayOptions: undefined,
      signal: undefined,
      settings: { promptCacheAffinityEnabled: false },
      log: makeLog(),
      handleSingleModel: async (
        _b: unknown,
        modelStr: string,
        target?: { connectionId?: string | null }
      ) => {
        attemptedModels.push(modelStr);
        if (modelStr === "gemini/gemini-embedding-2" && step1ShouldFail) {
          return Response.json(
            { error: { message: "rate limited", type: "rate_limit_error" } },
            { status: 429 }
          );
        }
        return Response.json({
          object: "list",
          data: [{ object: "embedding", index: 0, embedding: [0.1, 0.2] }],
          model: modelStr,
          connectionId: target?.connectionId ?? null,
        });
      },
    });
    return { response, attemptedModels };
  }

  // Turn 1: Step 1 fails with 429 → fails over to pinned Step 2 (conn-ollama)
  const first = await sendEmbeddingRequest();
  assert.equal(first.response.status, 200);
  assert.deepEqual(first.attemptedModels, [
    "gemini/gemini-embedding-2",
    "ollama-local/nomic-embed-text",
  ]);
  assert.equal(
    stick.peekStickyConnectionId(probe.messageHash!),
    null,
    "Step 2 failover on /v1/embeddings must NOT record a sticky binding"
  );

  // Step 1 recovers; subsequent identical healthcheck probes must route directly to Step 1 with 0 fallbacks
  step1ShouldFail = false;
  for (let i = 0; i < 3; i++) {
    const next = await sendEmbeddingRequest();
    assert.equal(next.response.status, 200);
    assert.deepEqual(
      next.attemptedModels,
      ["gemini/gemini-embedding-2"],
      `recovered request #${i + 1} must hit Step 1 immediately with 0 fallbacks`
    );
    assert.equal(stick.peekStickyConnectionId(probe.messageHash!), null);
  }
});

test("applySessionStickiness: respectDeclaredOrder never promotes stickyIdx > 0 and does not refresh lastUsedAt", async () => {
  const targets = [makeTarget("conn-1"), makeTarget("conn-2"), makeTarget("conn-3")];
  const messages = [{ role: "user", content: "preserve priority order" }];
  const namespace = "priority-combo";

  const originalNow = Date.now;
  let now = 1_700_000_000_000;
  Date.now = () => now;
  try {
    const initial = await stick.applySessionStickiness(targets, messages, namespace, {
      respectDeclaredOrder: true,
    });
    assert.ok(initial.messageHash);
    assert.equal(initial.stuck, false);
    stick.recordStickyBinding(initial.messageHash!, "conn-2", namespace);

    // 10 minutes later: with respectDeclaredOrder: true, conn-2 must NOT be promoted ahead of conn-1
    now += 10 * 60 * 1000;
    const preserved = await stick.applySessionStickiness(targets, messages, namespace, {
      respectDeclaredOrder: true,
    });
    assert.equal(preserved.stuck, false);
    assert.equal(preserved.messageHash, initial.messageHash);
    assert.deepEqual(
      preserved.targets.map((t) => t.connectionId),
      ["conn-1", "conn-2", "conn-3"]
    );

    // 6 more minutes later (16 min since creation, only 6 min since the respectDeclaredOrder call):
    // because lastUsedAt was NOT refreshed, the 15-min TTL has now expired even for non-priority callers.
    now += 6 * 60 * 1000;
    const afterTtl = await stick.applySessionStickiness(targets, messages, namespace);
    assert.equal(
      afterTtl.stuck,
      false,
      "binding should have expired because respectDeclaredOrder must not refresh lastUsedAt"
    );
    assert.equal(stick.peekStickyConnectionId(initial.messageHash!), null);
  } finally {
    Date.now = originalNow;
  }
});

test("applySessionStickiness: respectDeclaredOrder keeps stickyIdx === 0 intact when healthy and clears when unhealthy", async () => {
  const targets = [makeTarget("conn-1"), makeTarget("conn-2"), makeTarget("conn-3")];
  const messages = [{ role: "user", content: "index-zero sticky check" }];
  const namespace = "priority-idx0";

  const initial = await stick.applySessionStickiness(targets, messages, namespace, {
    respectDeclaredOrder: true,
  });
  assert.ok(initial.messageHash);
  stick.recordStickyBinding(initial.messageHash!, "conn-1", namespace);

  // Healthy sticky target at index 0 remains stuck in place without reordering
  const healthy = await stick.applySessionStickiness(targets, messages, namespace, {
    respectDeclaredOrder: true,
  });
  assert.equal(healthy.stuck, true);
  assert.deepEqual(
    healthy.targets.map((t) => t.connectionId),
    ["conn-1", "conn-2", "conn-3"]
  );
  assert.equal(stick.peekStickyConnectionId(initial.messageHash!), "conn-1");

  // Unhealthy sticky target at index 0 still runs the health/quota/headroom gate and clears the binding
  stick.__setStickinessQuotaCheckerForTests((id) => id === "conn-1");
  const unhealthy = await stick.applySessionStickiness(targets, messages, namespace, {
    respectDeclaredOrder: true,
  });
  assert.equal(unhealthy.stuck, false);
  assert.deepEqual(
    unhealthy.targets.map((t) => t.connectionId),
    ["conn-1", "conn-2", "conn-3"]
  );
  assert.equal(stick.peekStickyConnectionId(initial.messageHash!), null);
});

test("resolveComboTargetPipeline: priority respects declared order while fill-first / least-used honor sticky bindings on chat & responses", async () => {
  const surfaces = [
    {
      endpointPath: "/v1/chat/completions",
      body: { messages: [{ role: "user", content: "pipeline-order-check" }] },
    },
    {
      endpointPath: "/v1/responses",
      body: {
        input: [{ role: "user", content: [{ type: "input_text", text: "pipeline-order-check" }] }],
      },
    },
  ];

  for (const surface of surfaces) {
    // 1. priority strategy (stickinessRespectsDeclaredOrder: true) keeps Step 1 at index 0
    const prioComboName = `prio-${surface.endpointPath}`;
    const prioProbe = await stick.applySessionStickiness(
      [makeTarget("conn-1"), makeTarget("conn-2"), makeTarget("conn-3")],
      [{ role: "user", content: "pipeline-order-check" }],
      prioComboName
    );
    assert.ok(prioProbe.messageHash);
    stick.recordStickyBinding(prioProbe.messageHash!, "conn-2", prioComboName);

    const prioResult = await resolveComboTargetPipeline(
      makePipelineDeps({
        strategy: "priority",
        endpointPath: surface.endpointPath,
        body: surface.body,
        combo: {
          ...makePipelineDeps().combo,
          id: prioComboName,
          name: prioComboName,
        },
      })
    );
    assert.ok(!("earlyResponse" in prioResult));
    if ("earlyResponse" in prioResult) return;
    assert.equal(
      prioResult.orderedTargets[0]?.connectionId,
      "conn-1",
      `priority on ${surface.endpointPath} must keep Step 1 at index 0`
    );
    assert.equal(prioResult.sticky.stuck, false);

    // 2. non-priority strategies (stickinessRespectsDeclaredOrder: false) still honor sticky bindings
    for (const strategy of ["fill-first", "least-used"] as const) {
      const comboName = `${strategy}-${surface.endpointPath}`;
      const probe = await stick.applySessionStickiness(
        [makeTarget("conn-1"), makeTarget("conn-2"), makeTarget("conn-3")],
        [{ role: "user", content: "pipeline-order-check" }],
        comboName
      );
      assert.ok(probe.messageHash);
      stick.recordStickyBinding(probe.messageHash!, "conn-2", comboName);

      const res = await resolveComboTargetPipeline(
        makePipelineDeps({
          strategy,
          endpointPath: surface.endpointPath,
          body: surface.body,
          combo: {
            ...makePipelineDeps().combo,
            id: comboName,
            name: comboName,
          },
        })
      );
      assert.ok(!("earlyResponse" in res));
      if ("earlyResponse" in res) return;
      assert.equal(
        res.orderedTargets[0]?.connectionId,
        "conn-2",
        `${strategy} on ${surface.endpointPath} should promote sticky conn-2`
      );
      assert.equal(res.sticky.stuck, true);
    }
  }
});

test("resolveComboTargetPipeline: /v1/embeddings bypasses stickiness for ALL strategies without wiping shared combo bindings", async () => {
  for (const strategy of ["priority", "fill-first", "least-used"] as const) {
    const comboName = `shared-embed-${strategy}`;
    const probe = await stick.applySessionStickiness(
      [makeTarget("conn-1"), makeTarget("conn-2"), makeTarget("conn-3")],
      [{ role: "user", content: "healthcheck" }],
      comboName
    );
    assert.ok(probe.messageHash);
    stick.recordStickyBinding(probe.messageHash!, "conn-2", comboName);

    const res = await resolveComboTargetPipeline(
      makePipelineDeps({
        strategy,
        endpointPath: "/v1/embeddings",
        body: { model: comboName, input: ["healthcheck"] },
        combo: {
          ...makePipelineDeps().combo,
          id: comboName,
          name: comboName,
        },
      })
    );
    assert.ok(!("earlyResponse" in res));
    if ("earlyResponse" in res) return;
    assert.equal(
      res.sticky.messageHash,
      null,
      `${strategy} on /v1/embeddings must return null messageHash`
    );
    assert.equal(res.sticky.stuck, false, `${strategy} on /v1/embeddings must not stick`);
    assert.equal(
      res.orderedTargets[0]?.connectionId,
      "conn-1",
      `${strategy} on /v1/embeddings must keep Step 1 first`
    );
    assert.equal(
      stick.peekStickyConnectionId(probe.messageHash!),
      "conn-2",
      "/v1/embeddings exemption must not wipe shared combo bindings"
    );
  }
});
