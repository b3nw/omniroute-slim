/**
 * #39 review round 1 — key policy and scope on every decision route, in both URL forms
 * (`/v1/...` and the Next.js `/api/v1/...` path):
 *   - `allowedEndpoints` holds on `/api/v1/*` (the category resolver normalizes the path);
 *   - a deny-only `blockedModels` key (all-models mode, empty allowlist) is enforced;
 *   - provider/model token limits are checked on the dimensions the usage recorder charges;
 *   - decision catalogs only list rows a connection inside the key's scope can serve;
 *   - oversized Gemini collections are a 400 before any policy or upstream work.
 * Every refusal happens before credential selection: no upstream call is made.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { useDecollidedMigrationsDir } from "./helpers/decollidedMigrationsDir.ts";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-decisions-policy-39-"));
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.API_KEY_SECRET = process.env.API_KEY_SECRET || "decisions-policy-39-secret";
delete process.env.GEMINI_API_KEY;
delete process.env.GOOGLE_API_KEY;
useDecollidedMigrationsDir();

const core = await import("../../src/lib/db/core.ts");
const providersDb = await import("../../src/lib/db/providers.ts");
const apiKeysDb = await import("../../src/lib/db/apiKeys.ts");
const tokenLimits = await import("../../src/lib/db/tokenLimits.ts");
const { createDecisionsRouteHandlers } =
  await import("../../src/app/api/v1/_shared/decisionsRoute.ts");
const decisionsRoute = await import("../../src/app/api/v1/decisions/route.ts");
const systemOneRoute = await import("../../src/app/api/v1/systemone/route.ts");
const systemOneModelsRoute = await import("../../src/app/api/v1/systemone/models/route.ts");
const { resolveDecisionCatalogScope } =
  await import("../../src/app/api/v1/_shared/decisionAccess.ts");
const { filterDecisionRowsToScope } =
  await import("../../src/app/api/v1/_shared/decisionModelProjection.ts");
const { resolveEndpointCategory } =
  await import("../../src/shared/constants/endpointCategories.ts");

const OPENAI_BODY = {
  model: "openai/gpt-6-luna",
  input: "The customer asks for a refund",
  questions: [{ type: "predicate", name: "refund", instructions: "Is a refund due?" }],
};
const GEMINI_BODY = {
  model: "gemini/gemini-decision-1",
  input: "A customer asks for a refund",
  questions: { refund: { type: "noul", instructions: "Is a refund due?" } },
};
const SYSTEMONE_BODY = {
  model: "typesafe/jev-latest",
  state: "The customer asks for a refund",
  questions: { risk: { type: "choice", choices: ["low", "high"] } },
};

test.after(() => {
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

async function seedConnection(provider: string, name: string) {
  return providersDb.createProviderConnection({
    provider,
    authType: "apikey",
    name,
    apiKey: `sk-${name}`,
    isActive: true,
    testStatus: "active",
    providerSpecificData: {},
  });
}

const connections = {
  openai: await seedConnection("openai", "policy-openai"),
  typesafe: await seedConnection("typesafe", "policy-typesafe"),
  openrouter: await seedConnection("openrouter", "policy-openrouter"),
  gemini: await seedConnection("gemini", "policy-gemini"),
};

async function createKey(name: string, permissions: Record<string, unknown> = {}) {
  const key = await apiKeysDb.createApiKey(name, "machine-39");
  if (Object.keys(permissions).length > 0) {
    await apiKeysDb.updateApiKeyPermissions(key.id, permissions);
  }
  apiKeysDb.clearApiKeyCaches();
  return key;
}

function request(url: string, bearer: string, body?: unknown) {
  const headers: Record<string, string> = { Authorization: `Bearer ${bearer}` };
  if (body === undefined) return new Request(`http://localhost${url}`, { headers });
  headers["Content-Type"] = "application/json";
  return new Request(`http://localhost${url}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

/** Decision handlers whose every upstream path (OpenAI, Gemini, System One) is counted. */
function countedUpstream() {
  const calls: string[] = [];
  const handlers = createDecisionsRouteHandlers({
    transport: (async () => {
      calls.push("openai");
      return Response.json({ model: "gpt-6-luna", answers: [], usage: {} });
    }) as never,
    geminiWorkflow: async () => {
      calls.push("gemini");
      return Response.json({ answers: {} });
    },
  });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    calls.push("systemone");
    return Response.json({ model: "typesafe/jev-latest", answers: {}, usage: {} });
  }) as typeof fetch;
  return { calls, handlers, restore: () => (globalThis.fetch = originalFetch) };
}

test("the /api/v1 route form resolves to the same endpoint category as /v1", () => {
  for (const pathname of [
    "/api/v1/decisions",
    "/api/v1/systemone",
    "/api/v1/systemone/models",
    "/api/v1/decisions/extra",
  ]) {
    assert.equal(resolveEndpointCategory(pathname), "decisions", pathname);
  }
  assert.equal(resolveEndpointCategory("/api/v1/chat/completions"), "chat");
  assert.equal(resolveEndpointCategory("/api/v1/decisionsx"), null);
  assert.equal(resolveEndpointCategory("/api/keys"), null);
  assert.equal(resolveEndpointCategory("/api/v1"), null);
});

test("a chat-only key gets 403 on every decision route in both URL forms", async () => {
  const chatOnly = await createKey("policy-chat-only", { allowedEndpoints: ["chat"] });
  const upstream = countedUpstream();
  try {
    for (const prefix of ["/v1", "/api/v1"]) {
      const responses = [
        await upstream.handlers.POST(request(`${prefix}/decisions`, chatOnly.key, OPENAI_BODY)),
        await upstream.handlers.POST(request(`${prefix}/decisions`, chatOnly.key, GEMINI_BODY)),
        await systemOneRoute.POST(request(`${prefix}/systemone`, chatOnly.key, SYSTEMONE_BODY)),
        await decisionsRoute.GET(request(`${prefix}/decisions`, chatOnly.key)),
        await systemOneRoute.GET(request(`${prefix}/systemone`, chatOnly.key)),
        await systemOneModelsRoute.GET(request(`${prefix}/systemone/models`, chatOnly.key)),
      ];
      for (const response of responses) {
        assert.equal(response.status, 403, `${prefix}: ${await response.clone().text()}`);
        assert.match(await response.text(), /decisions/);
      }
    }
    assert.deepEqual(upstream.calls, []);
  } finally {
    upstream.restore();
  }
});

test("deny-only blockedModels keys are enforced on Gemini, OpenAI and System One", async () => {
  const keys = {
    gemini: await createKey("policy-deny-gemini", { blockedModels: ["gemini/*"] }),
    openai: await createKey("policy-deny-openai", { blockedModels: ["openai/*"] }),
    typesafe: await createKey("policy-deny-typesafe", { blockedModels: ["typesafe/*"] }),
  };
  const info = await apiKeysDb.getApiKeyMetadata(keys.gemini.key);
  assert.notEqual(info?.modelAccessMode, "restricted", "the key stays in all-models mode");
  assert.deepEqual(info?.allowedModels ?? [], []);

  const upstream = countedUpstream();
  try {
    const statuses = [
      (await upstream.handlers.POST(request("/v1/decisions", keys.gemini.key, GEMINI_BODY))).status,
      (
        await upstream.handlers.POST(
          request("/v1/decisions", keys.gemini.key, { ...GEMINI_BODY, model: "gemini-decision-1" })
        )
      ).status,
      (await upstream.handlers.POST(request("/v1/decisions", keys.openai.key, OPENAI_BODY))).status,
      (await systemOneRoute.POST(request("/v1/systemone", keys.typesafe.key, SYSTEMONE_BODY)))
        .status,
      (
        await systemOneRoute.POST(
          request("/v1/systemone", keys.typesafe.key, { ...SYSTEMONE_BODY, model: "jev-latest" })
        )
      ).status,
    ];
    assert.deepEqual(statuses, [403, 403, 403, 403, 403]);
    assert.deepEqual(upstream.calls, []);
  } finally {
    upstream.restore();
  }
});

function exhaustTokenLimit(apiKeyId: string, scopeType: "provider" | "model", scopeValue: string) {
  const limit = tokenLimits.upsertTokenLimit({
    apiKeyId,
    scopeType,
    scopeValue,
    tokenLimit: 1,
    resetInterval: "monthly",
  });
  const { windowStart } = tokenLimits.resetWindowIfElapsed(limit, Date.now());
  tokenLimits.incrementWindowTokens(limit.id, windowStart, 5);
}

test("provider and model token limits block decisions before credential selection", async () => {
  const byProvider = await createKey("policy-tokens-provider");
  for (const provider of ["openai", "gemini", "typesafe"]) {
    exhaustTokenLimit(byProvider.id, "provider", provider);
  }
  // System One charges the bare upstream model: the same dimension is checked up front.
  const byModel = await createKey("policy-tokens-model");
  exhaustTokenLimit(byModel.id, "model", "jev-latest");

  const upstream = countedUpstream();
  try {
    const responses = [
      await upstream.handlers.POST(request("/v1/decisions", byProvider.key, OPENAI_BODY)),
      await upstream.handlers.POST(request("/v1/decisions", byProvider.key, GEMINI_BODY)),
      await systemOneRoute.POST(request("/v1/systemone", byProvider.key, SYSTEMONE_BODY)),
      await systemOneRoute.POST(request("/v1/systemone", byModel.key, SYSTEMONE_BODY)),
    ];
    for (const response of responses) {
      assert.equal(response.status, 429, await response.clone().text());
      assert.match(await response.text(), /Token limit exceeded/);
    }
    assert.deepEqual(upstream.calls, []);
  } finally {
    upstream.restore();
  }
});

const CATALOG_ROWS = [
  { id: "openai/gpt-6-luna", owned_by: "openai", api_format: "decisions" },
  { id: "openrouter/typesafe/jev-1.13", owned_by: "openrouter", api_format: "systemone" },
  { id: "typesafe/jev-latest", owned_by: "typesafe", root: "jev-latest", api_format: "systemone" },
  { id: "gemini/gemini-decision-1", owned_by: "gemini", api_format: "gemini-decisions" },
];

test("catalog rows are kept only when a connection in the key's scope serves them", async () => {
  const ids = async (allowed: string[] | null) =>
    (await filterDecisionRowsToScope(CATALOG_ROWS, allowed)).map((row) => row.id);
  assert.equal((await ids(null)).length, CATALOG_ROWS.length, "unrestricted keys see every row");
  assert.deepEqual(await ids([String(connections.typesafe.id)]), ["typesafe/jev-latest"]);
  assert.deepEqual(await ids([String(connections.openai.id)]), ["openai/gpt-6-luna"]);
  assert.deepEqual(await ids([String(connections.openrouter.id)]), [
    "openrouter/typesafe/jev-1.13",
  ]);
  assert.deepEqual(await ids([]), []);

  // A quota-exclusive key whose pools resolve to no connection lists nothing (not "all").
  const quota = await resolveDecisionCatalogScope({ id: "q", allowedQuotas: ["missing-pool"] });
  assert.equal(quota.rejection, null);
  assert.deepEqual(quota.allowedConnections, []);
});

test("decision catalog routes never advertise out-of-scope providers", async () => {
  const scoped = await createKey("policy-catalog-typesafe", {
    allowedConnections: [String(connections.typesafe.id)],
  });
  const listed = async (response: Response) => {
    // 503 = a degraded catalog with nothing left to list (still a list envelope).
    assert.ok([200, 503].includes(response.status), await response.clone().text());
    const payload = (await response.json()) as { data?: Array<{ id: string }> };
    return (payload.data ?? []).map((row) => row.id);
  };
  for (const prefix of ["/v1", "/api/v1"]) {
    const all = await listed(
      await systemOneModelsRoute.GET(request(`${prefix}/systemone/models`, scoped.key))
    );
    assert.ok(all.includes("typesafe/jev-latest"), JSON.stringify(all));
    assert.ok(
      all.every((id) => id.startsWith("typesafe/")),
      `only typesafe rows: ${JSON.stringify(all)}`
    );
    const native = await listed(
      await decisionsRoute.GET(request(`${prefix}/decisions`, scoped.key))
    );
    assert.deepEqual(native, [], "no in-scope OpenAI or Gemini connection");
    const systemOne = await listed(
      await systemOneRoute.GET(request(`${prefix}/systemone`, scoped.key))
    );
    assert.ok(
      systemOne.every((id) => id.startsWith("typesafe/")),
      JSON.stringify(systemOne)
    );
  }
});

test("an oversized Gemini collection is a 400 before the workflow runs", async () => {
  const key = await createKey("policy-gemini-bounds");
  const upstream = countedUpstream();
  try {
    const oversized = { ...GEMINI_BODY, input: Array(1001).fill({ type: "text", text: "x" }) };
    const response = await upstream.handlers.POST(request("/v1/decisions", key.key, oversized));
    assert.equal(response.status, 400);
    assert.deepEqual(upstream.calls, []);
  } finally {
    upstream.restore();
  }
});
